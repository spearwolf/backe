import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { type LoopFixture, loopFixture } from '../../test/helpers/loop.ts';
import { BackeError } from '../core/errors.ts';
import { syncNow } from '../services/sync.ts';
import { insertRun, insertStepEvent, updateRun } from './db/tables.ts';
import { readJournal } from './journal.ts';
import { reap } from './reaper.ts';
import type { HarnessRuntime, SpawnSpec } from './runtime/types.ts';

const noSpawn = { sleep: async () => {}, spawn: () => {} };
const NOW = new Date('2026-06-01T10:00:00.000Z');

let f: LoopFixture;

beforeEach(async () => {
  f = await loopFixture({ slots: ['bs-w1'], script: () => ({ kind: 'hang' }) });
});

afterEach(async () => {
  await f.runtime.settle();
  expect(f.runtime.errors).toEqual([]);
});

const deps = () => f.deps({ now: () => NOW });

const spec = (run: string): SpawnSpec => ({
  run,
  issue: 'bk-x',
  phase: 'run',
  slot: 'bs-w1',
  harness: 'fake',
  prompt: '',
  cwd: '/x',
  addDirs: [],
  env: {},
  mcpServers: [],
  allow: [],
});

function run(issue: string, handle: string, status: 'running' | 'done' = 'running') {
  const row = insertRun(f.db, {
    issue_id: issue,
    phase: 'run',
    slot: 'bs-w1',
    harness: 'fake',
    cwd: '/x',
    handle,
    status: 'running',
    started_at: NOW.toISOString(),
    heartbeat_at: NOW.toISOString(),
  });
  if (status !== 'running') updateRun(f.db, row.id, { status });
  return row;
}

const journal = () => readJournal(f.db, { limit: 100 }).events.reverse();

test('kills handles without a running run and keeps those of running runs', async () => {
  const owned = await f.runtime.spawn(spec('a'));
  const ended = await f.runtime.spawn(spec('b'));
  const orphan = await f.runtime.spawn(spec('c'));
  run('bk-a', owned);
  run('bk-b', ended, 'done');

  await reap(deps());

  expect(f.runtime.killed).toEqual([ended, orphan]);
  expect(await f.runtime.list()).toEqual([owned]);
  const kills = journal().filter((e) => e.action === 'kill');
  expect(kills.map((e) => [e.rule, e.status])).toEqual([
    ['reaper', 'started'],
    ['reaper', 'succeeded'],
    ['reaper', 'started'],
    ['reaper', 'succeeded'],
  ]);
  expect(JSON.parse(kills[0]?.payload_json ?? '{}')).toEqual({ runtime: 'acp', handle: ended });
});

test('a failing kill is journalled and the reaper goes on', async () => {
  const broken: HarnessRuntime = {
    spawn: async () => 'x',
    alive: async () => true,
    kill: async () => {
      throw new BackeError('unexpected', 'no such process');
    },
    link: () => undefined,
    list: async () => ['h1'],
    onExit: () => () => {},
  };
  const orphan = await f.runtime.spawn(spec('c'));
  await reap(f.deps({ now: () => NOW, runtimes: { 'remote-control': broken, acp: f.runtime } }));
  expect(f.runtime.killed).toEqual([orphan]);
  expect(
    journal()
      .filter((e) => e.action === 'kill')
      .map((e) => e.status),
  ).toEqual(['started', 'failed', 'started', 'succeeded']);
});

test('cleans the scratch directories of finished issues only', async () => {
  const done = await f.issue({ title: 'done', state: 'done' });
  const cancelled = await f.issue({ title: 'cancelled', state: 'cancelled' });
  const open = await f.issue({ title: 'open', state: 'in_progress' });
  await syncNow(await f.b.context(), noSpawn);
  for (const id of [done, cancelled, open, 'bk-unknown']) {
    await mkdir(join(f.paths.scratch, id), { recursive: true });
  }

  await reap(deps());

  expect(existsSync(join(f.paths.scratch, done))).toBe(false);
  expect(existsSync(join(f.paths.scratch, cancelled))).toBe(false);
  expect(existsSync(join(f.paths.scratch, open))).toBe(true);
  expect(existsSync(join(f.paths.scratch, 'bk-unknown'))).toBe(true);
  expect(
    journal()
      .filter((e) => e.action === 'cleanup' && e.status === 'succeeded')
      .map((e) => [e.rule, e.issue_id]),
  ).toEqual(
    expect.arrayContaining([
      ['reaper', done],
      ['reaper', cancelled],
    ]),
  );
});

test('without a scratch directory there is nothing to clean', async () => {
  await reap(deps());
  expect(existsSync(f.paths.scratch)).toBe(false);
});

test('prunes journal entries older than 90 days', async () => {
  const entry = {
    tick: 1,
    issue_id: null,
    run_id: null,
    action: 'x',
    rule: '2.1',
    status: 'succeeded' as const,
    payload_json: null,
  };
  insertStepEvent(f.db, entry, new Date('2026-01-01T00:00:00.000Z'));
  insertStepEvent(f.db, entry, new Date('2026-05-01T00:00:00.000Z'));
  await reap(deps());
  expect(journal().map((e) => e.created_at)).toEqual(['2026-05-01T00:00:00.000Z']);
});
