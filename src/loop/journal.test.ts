import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { tempDir } from '../../test/helpers/backlog.ts';
import { BackeError } from '../core/errors.ts';
import { openStateDb } from './db/open.ts';
import { insertRun, insertStepEvent } from './db/tables.ts';
import {
  type JournalEntry,
  journaled,
  journalSkip,
  pruneJournal,
  readJournal,
  Skipped,
} from './journal.ts';

const T0 = new Date('2026-03-01T10:00:00.000Z');
const clock = () => T0;

async function open(): Promise<DatabaseSync> {
  const { db } = openStateDb(join(await tempDir(), 'state.db'));
  // step_events.run_id verweist per Fremdschlüssel auf runs
  insertRun(db, {
    issue_id: 'bk-a',
    phase: 'build',
    slot: 'bs-w1',
    harness: null,
    cwd: '/tmp/x',
    handle: null,
    status: 'running',
    started_at: T0.toISOString(),
    heartbeat_at: T0.toISOString(),
  });
  return db;
}

const entry = {
  tick: 3,
  issue_id: 'bk-a',
  run_id: 'bs-bk-a-build-1',
  action: 'start_run',
  rule: '3.2',
} satisfies JournalEntry;

/** Alle Einträge aufsteigend (älteste zuerst). */
const all = (db: DatabaseSync) => readJournal(db, { limit: 100 }).events.reverse();

describe('journaled', () => {
  test('issueOf setzt die issue_id nur der Abschlusszeile aus dem Ergebnis', async () => {
    const db = await open();
    const bare = { tick: 3, action: 'claim', rule: '3.2' } as const;
    await journaled(db, bare, async () => ({ issue: 'bk-a' }), {
      now: clock,
      issueOf: (r) => r.issue,
    });
    await journaled(db, bare, async () => new Skipped('no_candidate'), {
      now: clock,
      issueOf: (r) => (r as { issue?: string }).issue,
    });
    expect(all(db).map((e) => [e.status, e.issue_id])).toEqual([
      ['started', null],
      ['succeeded', 'bk-a'],
      ['started', null],
      ['skipped', null],
    ]);
  });

  test('Erfolg schreibt started und succeeded mit Ergebnis', async () => {
    const db = await open();
    const result = await journaled(
      db,
      { ...entry, payload: { a: 1 } },
      async () => ({ ok: true }),
      { now: clock },
    );
    expect(result).toEqual({ ok: true });
    const events = all(db);
    expect(events.map((e) => e.status)).toEqual(['started', 'succeeded']);
    expect(events[0]).toMatchObject({
      tick: 3,
      issue_id: 'bk-a',
      run_id: 'bs-bk-a-build-1',
      action: 'start_run',
      rule: '3.2',
      payload_json: '{"a":1}',
      created_at: T0.toISOString(),
    });
    expect(events[1]?.payload_json).toBe('{"ok":true}');
  });

  test('ohne Payload und ohne Ergebnis bleibt payload_json null; issue_id und run_id werden null', async () => {
    const db = await open();
    await journaled(db, { tick: 1, action: 'noop', rule: 'reaper' }, async () => undefined);
    const events = all(db);
    expect(events.map((e) => e.payload_json)).toEqual([null, null]);
    expect(events[0]).toMatchObject({ issue_id: null, run_id: null });
  });

  test('Fehler schreibt failed mit message und code und wirft dieselbe Instanz', async () => {
    const db = await open();
    const error = new BackeError('conflict', 'kaputt');
    await expect(
      journaled(db, entry, async () => {
        throw error;
      }),
    ).rejects.toBe(error);
    const events = all(db);
    expect(events.map((e) => e.status)).toEqual(['started', 'failed']);
    expect(JSON.parse(events[1]?.payload_json ?? '')).toEqual({
      error: { code: 'conflict', message: 'kaputt' },
    });
  });

  test('ein fremder Fehler ohne code und ein Nicht-Error werden aufgezeichnet', async () => {
    const db = await open();
    await expect(
      journaled(db, entry, async () => {
        throw new Error('plain');
      }),
    ).rejects.toThrow('plain');
    await expect(
      journaled(db, entry, async () => {
        throw 'text';
      }),
    ).rejects.toBe('text');
    const failed = all(db).filter((e) => e.status === 'failed');
    expect(failed.map((e) => JSON.parse(e.payload_json ?? ''))).toEqual([
      { error: { message: 'plain' } },
      { error: { message: 'text' } },
    ]);
  });

  test('liefert fn ein Skipped, schließt der Eintrag als skipped mit Grund', async () => {
    const db = await open();
    const result = await journaled(db, entry, async () => new Skipped('no_candidate'), {
      now: clock,
    });
    expect(result).toBeInstanceOf(Skipped);
    const events = all(db);
    expect(events.map((e) => e.status)).toEqual(['started', 'skipped']);
    expect(JSON.parse(events[1]?.payload_json ?? '')).toEqual({ reason: 'no_candidate' });
  });

  test('afterStarted wirft: nur started steht, fn läuft nicht', async () => {
    const db = await open();
    const fn = vi.fn(async () => 1);
    await expect(
      journaled(db, entry, fn, {
        afterStarted: () => {
          throw new Error('crash');
        },
      }),
    ).rejects.toThrow('crash');
    expect(fn).not.toHaveBeenCalled();
    expect(all(db).map((e) => e.status)).toEqual(['started']);
  });
});

describe('journalSkip', () => {
  test('schreibt genau einen skipped-Eintrag mit Grund', async () => {
    const db = await open();
    journalSkip(db, entry, 'on_hold', clock);
    const events = all(db);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ status: 'skipped', created_at: T0.toISOString() });
    expect(JSON.parse(events[0]?.payload_json ?? '')).toEqual({ reason: 'on_hold' });
  });

  test('ohne Uhr nimmt die Systemzeit', async () => {
    const db = await open();
    journalSkip(db, entry, 'x');
    expect(all(db)[0]?.created_at).toMatch(/^\d{4}-\d\d-\d\dT/);
  });
});

describe('readJournal', () => {
  test('paginiert absteigend nach id mit next_before und filtert nach Issue', async () => {
    const db = await open();
    for (let i = 0; i < 5; i++) {
      journalSkip(db, { ...entry, issue_id: i % 2 === 0 ? 'bk-a' : 'bk-b' }, `r${i}`, clock);
    }
    const p1 = readJournal(db, { limit: 2 });
    expect(p1.events.map((e) => e.id)).toEqual([5, 4]);
    expect(p1.next_before).toBe(4);
    const p2 = readJournal(db, { limit: 2, before: p1.next_before });
    expect(p2.events.map((e) => e.id)).toEqual([3, 2]);
    const p3 = readJournal(db, { limit: 2, before: p2.next_before });
    expect(p3.events.map((e) => e.id)).toEqual([1]);
    expect(p3.next_before).toBeUndefined();
    const a = readJournal(db, { issue: 'bk-a', limit: 10 });
    expect(a.events.map((e) => e.id)).toEqual([5, 3, 1]);
    expect(a.next_before).toBeUndefined();
  });

  test('genau limit Einträge ergeben kein next_before; leeres Journal liefert leere Seite', async () => {
    const db = await open();
    expect(readJournal(db, { limit: 3 })).toEqual({ events: [] });
    journalSkip(db, entry, 'a', clock);
    journalSkip(db, entry, 'b', clock);
    expect(readJournal(db, { limit: 2 }).next_before).toBeUndefined();
  });
});

describe('pruneJournal', () => {
  test('löscht 91 Tage alte Einträge und behält 89 Tage alte', async () => {
    const db = await open();
    const day = 24 * 60 * 60 * 1000;
    const row = (action: string) => ({
      tick: 1,
      issue_id: null,
      run_id: null,
      action,
      rule: 'reaper',
      status: 'skipped' as const,
      payload_json: null,
    });
    insertStepEvent(db, row('old'), new Date(T0.getTime() - 91 * day));
    insertStepEvent(db, row('young'), new Date(T0.getTime() - 89 * day));
    expect(pruneJournal(db, T0)).toBe(1);
    expect(all(db).map((e) => e.action)).toEqual(['young']);
    expect(pruneJournal(db, T0, 30)).toBe(1);
    expect(all(db)).toEqual([]);
  });
});
