import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { tempDir } from '../../test/helpers/backlog.ts';
import type { BackeError } from '../core/errors.ts';
import { setLocale } from '../i18n/locale.ts';
import { openStateDb } from './db/open.ts';
import { kvGet, kvSet } from './db/tables.ts';
import { acquireInstance, instanceStatus, releaseInstance } from './instance.ts';

const BOOT = Date.parse('2026-01-01T00:00:00.000Z');
const AFTER_BOOT = '2026-01-01T01:00:00.000Z';
const BEFORE_BOOT = '2025-12-31T00:00:00.000Z';

function env(alive: boolean, host = 'h1') {
  return { isAlive: () => alive, host, bootTime: BOOT };
}

async function open(): Promise<DatabaseSync> {
  return openStateDb(join(await tempDir(), 'state.db')).db;
}

function conflictOf(fn: () => void): BackeError {
  try {
    fn();
  } catch (error) {
    return error as BackeError;
  }
  throw new Error('expected conflict');
}

beforeEach(() => setLocale('en'));

test('a live pid on the same host conflicts and names host and pid', async () => {
  const db = await open();
  kvSet(db, 'instance', JSON.stringify({ host: 'h1', pid: 42, started_at: AFTER_BOOT }));
  const error = conflictOf(() =>
    acquireInstance(db, { host: 'h1', pid: 7, started_at: AFTER_BOOT }, env(true)),
  );
  expect(error.code).toBe('conflict');
  expect(error.message).toContain('h1');
  expect(error.message).toContain('42');
  expect(error.hint).toContain('backe loop status');
  expect(JSON.parse(kvGet(db, 'instance') ?? '{}').pid).toBe(42);
});

test('a dead pid is taken over', async () => {
  const db = await open();
  kvSet(db, 'instance', JSON.stringify({ host: 'h1', pid: 42, started_at: AFTER_BOOT }));
  acquireInstance(db, { host: 'h1', pid: 7, started_at: AFTER_BOOT }, env(false));
  expect(JSON.parse(kvGet(db, 'instance') ?? '{}')).toEqual({
    host: 'h1',
    pid: 7,
    started_at: AFTER_BOOT,
  });
});

test('an entry from before the last boot is taken over although the pid is alive', async () => {
  const db = await open();
  kvSet(db, 'instance', JSON.stringify({ host: 'h1', pid: 42, started_at: BEFORE_BOOT }));
  acquireInstance(db, { host: 'h1', pid: 7, started_at: AFTER_BOOT }, env(true));
  expect(JSON.parse(kvGet(db, 'instance') ?? '{}').pid).toBe(7);
});

test('a foreign host conflicts', async () => {
  const db = await open();
  kvSet(db, 'instance', JSON.stringify({ host: 'h2', pid: 42, started_at: AFTER_BOOT }));
  const error = conflictOf(() =>
    acquireInstance(db, { host: 'h1', pid: 7, started_at: AFTER_BOOT }, env(false)),
  );
  expect(error.message).toContain('h2');
});

test('an unparsable entry is taken over', async () => {
  const db = await open();
  kvSet(db, 'instance', 'not json');
  acquireInstance(db, { host: 'h1', pid: 7, started_at: AFTER_BOOT }, env(true));
  expect(JSON.parse(kvGet(db, 'instance') ?? '{}').pid).toBe(7);
});

test('the german conflict text names host and pid', async () => {
  setLocale('de');
  const db = await open();
  kvSet(db, 'instance', JSON.stringify({ host: 'h1', pid: 42, started_at: AFTER_BOOT }));
  const error = conflictOf(() =>
    acquireInstance(db, { host: 'h1', pid: 7, started_at: AFTER_BOOT }, env(true)),
  );
  expect(error.message).toContain('42');
  expect(error.hint).toContain('backe loop status');
});

test('releaseInstance removes only its own entry', async () => {
  const db = await open();
  acquireInstance(db, { host: 'h1', pid: 7, started_at: AFTER_BOOT }, env(true));
  releaseInstance(db, 8);
  expect(kvGet(db, 'instance')).toBeDefined();
  releaseInstance(db, 7);
  expect(kvGet(db, 'instance')).toBeUndefined();
});

test('releaseInstance tolerates a missing or unparsable entry', async () => {
  const db = await open();
  releaseInstance(db, 7);
  kvSet(db, 'instance', 'x');
  releaseInstance(db, 7);
  expect(kvGet(db, 'instance')).toBe('x');
});

test('instanceStatus agrees with acquireInstance', async () => {
  const db = await open();
  expect(instanceStatus(db, env(true))).toEqual({ running: false, host: null, pid: null });
  kvSet(db, 'instance', JSON.stringify({ host: 'h1', pid: 42, started_at: AFTER_BOOT }));
  expect(instanceStatus(db, env(true))).toEqual({ running: true, host: 'h1', pid: 42 });
  expect(instanceStatus(db, env(false)).running).toBe(false);
  expect(instanceStatus(db, env(true, 'h2')).running).toBe(true);
  kvSet(db, 'instance', JSON.stringify({ host: 'h1', pid: 42, started_at: BEFORE_BOOT }));
  expect(instanceStatus(db, env(true)).running).toBe(false);
  kvSet(db, 'instance', '{');
  expect(instanceStatus(db, env(true))).toEqual({ running: false, host: null, pid: null });
});

test('an entry with a pid of zero or below counts as not live', async () => {
  const db = await open();
  for (const pid of [0, -1]) {
    kvSet(db, 'instance', JSON.stringify({ host: 'h1', pid, started_at: AFTER_BOOT }));
    expect(instanceStatus(db, env(true)).running).toBe(false);
    acquireInstance(db, { host: 'h1', pid: 7, started_at: AFTER_BOOT }, env(true));
    expect(JSON.parse(kvGet(db, 'instance') ?? '{}').pid).toBe(7);
  }
});

test('read, check and write run in one write transaction: a racing start conflicts', async () => {
  const path = join(await tempDir(), 'state.db');
  const a = openStateDb(path).db;
  // `b` wartet nicht auf die Sperre: Im selben Thread kann `a` sie während der Wartezeit nie freigeben.
  const b = new DatabaseSync(path, { timeout: 0 });
  kvSet(a, 'instance', JSON.stringify({ host: 'h1', pid: 42, started_at: AFTER_BOOT }));
  let raced: BackeError | undefined;
  // Während `a` den toten Eintrag prüft, startet `b`: Ohne Transaktion schrieben beide ihren Eintrag.
  acquireInstance(
    a,
    { host: 'h1', pid: 7, started_at: AFTER_BOOT },
    {
      ...env(false),
      isAlive: () => {
        raced = conflictOf(() =>
          acquireInstance(b, { host: 'h1', pid: 8, started_at: AFTER_BOOT }, env(false)),
        );
        return false;
      },
    },
  );
  expect(raced?.code).toBe('conflict');
  expect(raced?.message).toBe('Another Backstube instance is starting right now');
  expect(raced?.hint).toContain('backe loop status');
  expect(JSON.parse(kvGet(b, 'instance') ?? '{}').pid).toBe(7);
});

test('any other error opening the transaction is thrown as is', async () => {
  const db = await open();
  db.exec('BEGIN');
  expect(() =>
    acquireInstance(db, { host: 'h1', pid: 7, started_at: AFTER_BOOT }, env(true)),
  ).toThrow(/transaction/);
  db.exec('ROLLBACK');
});
