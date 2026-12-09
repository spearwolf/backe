import { existsSync } from 'node:fs';
import { mkdir, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { addCodeRepo, type LoopFixture, loopFixture } from '../../test/helpers/loop.ts';
import { OPTIONS } from '../../test/helpers/loop-arbitraries.ts';
import { askless } from '../../test/helpers/loop-runtime.ts';
import { BackeError } from '../core/errors.ts';
import type { Issue } from '../core/schemas.ts';
import { git } from '../git/exec.ts';
import { editIssue, moveIssue, reopenIssue } from '../services/issues.ts';
import { openSnapshot } from '../services/read.ts';
import { closeSprint, createSprint } from '../services/sprints.ts';
import { syncNow } from '../services/sync.ts';
import { LoopConfigSchema } from './config.ts';
import { insertRun, insertStepEvent, kvGet, kvSet, type RunRow, updateRun } from './db/tables.ts';
import { readJournal } from './journal.ts';
import { reap } from './reaper.ts';
import type { HarnessRuntime, SpawnSpec } from './runtime/types.ts';
import { BUILTIN_WORKFLOWS } from './workflows.ts';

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
  mode: 'worktree',
  addDirs: [],
  env: {},
  mcpServers: [],
  allow: [],
});

function run(
  issue: string,
  handle: string,
  status: 'running' | 'done' = 'running',
  over: { harness?: string; started_at?: string; ended_at?: string } = {},
): RunRow {
  const started = over.started_at ?? NOW.toISOString();
  const row = insertRun(f.db, {
    issue_id: issue,
    phase: 'run',
    slot: 'bs-w1',
    harness: over.harness ?? 'fake',
    cwd: '/x',
    handle,
    status: 'running',
    started_at: started,
    heartbeat_at: started,
  });
  if (status !== 'running') {
    updateRun(f.db, row.id, {
      status,
      ...(over.ended_at === undefined ? {} : { ended_at: over.ended_at }),
    });
  }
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
    ...askless,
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

test('drops asked_ms of runs that no longer run (rueckfragen.md §2.4)', async () => {
  const running = run('bk-a', 'h-a');
  const parked = run('bk-b', 'h-b');
  updateRun(f.db, parked.id, { status: 'parked' });
  for (const id of [running.id, parked.id, 'bs-gone-run-1']) kvSet(f.db, `asked_ms:${id}`, '60000');

  await reap(deps());

  expect(kvGet(f.db, `asked_ms:${running.id}`)).toBe('60000');
  expect(kvGet(f.db, `asked_ms:${parked.id}`)).toBeUndefined();
  expect(kvGet(f.db, 'asked_ms:bs-gone-run-1')).toBeUndefined();
});

test('keeps ask_call only for running runs and for the parked session of an open issue (rueckfragen.md §2.5)', async () => {
  const owner = await f.b.context();
  const open = await f.issue({ title: 'open', state: 'in_progress' });
  const done = await f.issue({ title: 'done', state: 'done' });
  const replaced = await f.issue({ title: 'replaced', state: 'in_progress' });
  const running = run('bk-a', 'h-a');
  const parked = run(open, 'h-o');
  const parkedDone = run(done, 'h-d');
  const parkedOld = run(replaced, 'h-r1');
  const newer = run(replaced, 'h-r2');
  const ended = run('bk-c', 'h-c');
  for (const r of [parked, parkedDone, parkedOld]) updateRun(f.db, r.id, { status: 'parked' });
  updateRun(f.db, ended.id, { status: 'done' });
  for (const [id, r] of [
    [open, parked],
    [done, parkedDone],
    [replaced, newer],
  ] as const)
    await editIssue(owner, id, { props: [`backstube.session=${r.id}`] });
  await syncNow(owner, noSpawn);
  const ids = [running, parked, parkedDone, parkedOld, ended].map((r) => r.id);
  for (const id of [...ids, 'bs-gone-run-1']) kvSet(f.db, `ask_call:${id}`, '["bk-q"]');

  await reap(deps());

  const kept = [...ids, 'bs-gone-run-1'].filter(
    (id) => kvGet(f.db, `ask_call:${id}`) !== undefined,
  );
  expect(kept).toEqual([running.id, parked.id]);
});

test('drops resume_vetoes of finished or missing issues (rueckfragen.md §2.10)', async () => {
  const open = await f.issue({ title: 'open', state: 'in_progress' });
  const todo = await f.issue({ title: 'todo', state: 'todo' });
  const finished = await Promise.all(
    (['done', 'cancelled', 'rejected'] as const).map((state) => f.issue({ title: state, state })),
  );
  const all = [open, todo, ...finished, 'bk-gone'];
  for (const id of all) kvSet(f.db, `resume_vetoes:${id}`, '[{"id":"bk-q","old":"A"}]');

  await reap(deps());

  expect(all.filter((id) => kvGet(f.db, `resume_vetoes:${id}`) !== undefined)).toEqual([
    open,
    todo,
  ]);
});

/** Die Fake-Runtime, wie eine neue Instanz sie sieht: `list()` kennt keinen früheren Handle. */
function restarted(): HarnessRuntime {
  return {
    ...askless,
    spawn: (s) => f.runtime.spawn(s),
    alive: (h) => f.runtime.alive(h),
    kill: (h) => f.runtime.kill(h),
    link: () => undefined,
    list: async () => [],
    onExit: (l) => f.runtime.onExit(l),
  };
}

test('kills the living group of an ended run or a run of an earlier instance via its stored handle', async () => {
  const handles = {
    ended: await f.runtime.spawn(spec('a')),
    old: await f.runtime.spawn(spec('b')),
    earlier: await f.runtime.spawn(spec('c')),
    current: await f.runtime.spawn(spec('d')),
    ask: await f.runtime.spawn(spec('e')),
  };
  const recent = new Date(NOW.getTime() - 60_000).toISOString();
  const ended = run('bk-a', handles.ended, 'done', { ended_at: recent });
  run('bk-dead', 'fake-gone', 'done', { ended_at: recent });
  // Außerhalb der 24-Stunden-Grenze sucht der Reaper nicht mehr.
  run('bk-b', handles.old, 'done', { ended_at: '2026-05-31T09:00:00.000Z' });
  const earlier = run('bk-c', handles.earlier, 'running', {
    started_at: '2025-12-31T00:00:00.000Z',
  });
  run('bk-d', handles.current);
  // Rückfrage-Sessions (remote-control) übernimmt der Neustart, der Reaper beendet sie nicht.
  run('bk-e', handles.ask, 'done', { harness: 'ask', ended_at: recent });
  const cfg = LoopConfigSchema.parse({
    ...f.cfg,
    harnesses: { ...f.cfg.harnesses, ask: { runtime: 'remote-control', command: ['ask'] } },
  });
  const runtime = restarted();

  await reap(
    f.deps({ now: () => NOW, cfg, runtimes: { acp: runtime, 'remote-control': runtime } }),
  );

  expect(f.runtime.killed).toEqual([handles.ended, handles.earlier]);
  const kills = journal().filter((e) => e.action === 'kill' && e.status === 'succeeded');
  expect(kills.map((e) => [e.rule, e.run_id, e.issue_id])).toEqual([
    ['reaper', ended.id, 'bk-a'],
    ['reaper', earlier.id, 'bk-c'],
  ]);
  for (const h of [handles.old, handles.current, handles.ask]) await f.runtime.kill(h);
});

test('without an acp runtime there is no group to look for', async () => {
  run('bk-a', 'fake-x', 'done', { ended_at: NOW.toISOString() });
  await reap(f.deps({ now: () => NOW, runtimes: {} }));
  expect(journal().filter((e) => e.action === 'kill')).toEqual([]);
});

test('a failing liveness check skips the run', async () => {
  run('bk-a', 'fake-x', 'done', { ended_at: NOW.toISOString() });
  const runtime: HarnessRuntime = {
    ...restarted(),
    alive: async () => {
      throw new BackeError('unexpected', 'ps failed');
    },
  };
  await reap(f.deps({ now: () => NOW, runtimes: { acp: runtime } }));
  expect(journal().filter((e) => e.action === 'kill')).toEqual([]);
});

test('a handle once seen gone is never checked again by the same engine', async () => {
  run('bk-a', 'fake-gone', 'done', { ended_at: NOW.toISOString() });
  const alive = vi.fn(async () => false);
  const runtime: HarnessRuntime = { ...restarted(), alive };
  const d = f.deps({ now: () => NOW, runtimes: { acp: runtime } });
  await reap(d);
  await reap(d);
  expect(alive).toHaveBeenCalledTimes(1);
});

test('a failing search for traces or logs is journalled and the reaper goes on', async () => {
  // `logs` ist eine Datei statt eines Verzeichnisses.
  await mkdir(f.paths.dir, { recursive: true });
  await writeFile(f.paths.logs, 'not a directory');
  const d = deps();
  d.workdirs = {
    ...d.workdirs,
    traces: async () => {
      throw new BackeError('unexpected', 'git for-each-ref failed');
    },
  };
  insertStepEvent(
    f.db,
    {
      tick: 1,
      issue_id: null,
      run_id: null,
      action: 'x',
      rule: '2.1',
      status: 'succeeded',
      payload_json: null,
    },
    new Date('2026-01-01T00:00:00.000Z'),
  );
  await reap(d);
  const failed = journal().filter((e) => e.status === 'failed');
  expect(failed.map((e) => [e.action, e.rule])).toEqual([
    ['traces', 'reaper'],
    ['prune_logs', 'reaper'],
  ]);
  // Das Journal wurde trotzdem gekürzt.
  expect(journal().filter((e) => e.action === 'x')).toEqual([]);
});

test('removes logs older than 90 days', async () => {
  await mkdir(join(f.paths.logs, 'sub'), { recursive: true });
  const old = join(f.paths.logs, 'old.log');
  const young = join(f.paths.logs, 'young.log');
  await writeFile(old, 'x');
  await writeFile(young, 'y');
  await utimes(old, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));
  await utimes(young, new Date('2026-05-01T00:00:00Z'), new Date('2026-05-01T00:00:00Z'));
  await reap(deps());
  expect(existsSync(old)).toBe(false);
  expect(existsSync(young)).toBe(true);
  expect(existsSync(join(f.paths.logs, 'sub'))).toBe(true);
});

describe('worktrees', () => {
  const noSpawnSync = { sleep: async () => {}, spawn: () => {} };
  const hasBranch = async (clone: string, id: string) =>
    (
      await git(['show-ref', '--verify', '--quiet', `refs/heads/backstube/${id}`], {
        cwd: clone,
        okExitCodes: [1],
      })
    ).exitCode === 0;

  test('done: worktree and branch go; cancelled and rejected: the branch stays until the sprint is closed; open and unknown stay', async () => {
    const { clone } = await addCodeRepo(f, 'web');
    const owner = await f.b.context();
    await createSprint(owner, { slug: 's1' });
    const repos = ['web'];
    const ids = {
      done: await f.issue({ title: 'done', state: 'done', repos, sprints: ['s1'] }),
      cancelled: await f.issue({ title: 'c', state: 'cancelled', repos, sprints: ['s1'] }),
      rejected: await f.issue({ title: 'r', state: 'rejected', repos }),
      open: await f.issue({ title: 'o', state: 'in_progress', repos }),
    };
    await syncNow(owner, noSpawnSync);
    const cfg = LoopConfigSchema.parse({ ...f.cfg, repos: { web: { verify: ['true'] } } });
    const d = f.deps({ now: () => NOW, cfg });
    const backstube = await f.as('backstube');
    const { snapshot } = await openSnapshot(backstube);
    const path = (id: string) => join(f.paths.worktrees, 'web', id);
    for (const id of Object.values(ids)) {
      const issue = snapshot.issues.get(id)?.data as Issue;
      const r = await d.workdirs.prepare({ issue, workflow: BUILTIN_WORKFLOWS.direct });
      expect(r).toMatchObject({ cwd: path(id) });
    }
    await git(['worktree', 'add', '-q', '-b', 'backstube/bk-unknown', path('bk-unknown')], {
      cwd: clone,
    });
    await syncNow(backstube, noSpawnSync);

    await reap(d);

    expect(existsSync(path(ids.done))).toBe(false);
    expect(await hasBranch(clone, ids.done)).toBe(false);
    for (const id of [ids.cancelled, ids.rejected]) {
      expect(existsSync(path(id))).toBe(false);
      expect(await hasBranch(clone, id)).toBe(true);
    }
    expect(existsSync(path(ids.open))).toBe(true);
    expect(existsSync(path('bk-unknown'))).toBe(true);
    const cleanups = journal().filter((e) => e.action === 'cleanup' && e.status === 'succeeded');
    expect(cleanups.map((e) => e.issue_id).sort()).toEqual(
      [ids.done, ids.cancelled, ids.rejected].sort(),
    );
    // Nur der Branch von `done` geht, und das Journal hält ihn samt Commit fest.
    const payloads = Object.fromEntries(
      cleanups.map((e) => [e.issue_id, JSON.parse(e.payload_json ?? '{}')]),
    );
    expect(payloads[ids.done]).toEqual({
      branches: [{ repo: 'web', branch: `backstube/${ids.done}`, sha: expect.any(String) }],
    });
    expect(payloads[ids.done].branches[0].sha).toMatch(/^[0-9a-f]{40}$/);
    expect(payloads[ids.cancelled]).toEqual({ branches: [] });

    // Ein zweiter Lauf hat nichts zu tun, solange der Sprint offen ist.
    await reap(d);
    expect(journal().filter((e) => e.action === 'cleanup')).toHaveLength(6);

    await syncNow(owner, noSpawnSync);
    await closeSprint(owner, 's1', {});
    await syncNow(owner, noSpawnSync);
    await syncNow(backstube, noSpawnSync);
    await reap(d);

    expect(await hasBranch(clone, ids.cancelled)).toBe(false);
    // Ohne Sprint bleibt der Branch eines abgebrochenen Issues stehen.
    expect(await hasBranch(clone, ids.rejected)).toBe(true);
  });
  /** Ein weiteres `done`-Issue mit Worktree, nachdem `doneWithWorktree` das Repo angelegt hat. */
  async function doneSecond(): Promise<{ id: string; path: string }> {
    const id = await f.issue({ title: 'done 2', state: 'done', repos: ['web'] });
    await syncNow(await f.b.context(), noSpawnSync);
    const backstube = await f.as('backstube');
    await syncNow(backstube, noSpawnSync);
    const cfg = LoopConfigSchema.parse({ ...f.cfg, repos: { web: { verify: ['true'] } } });
    const { snapshot } = await openSnapshot(backstube);
    const issue = snapshot.issues.get(id)?.data as Issue;
    await f.deps({ cfg }).workdirs.prepare({ issue, workflow: BUILTIN_WORKFLOWS.direct });
    return { id, path: join(f.paths.worktrees, 'web', id) };
  }

  /** Ein `done`-Issue mit Worktree unter `web`; liefert ID und Pfad. */
  async function doneWithWorktree(): Promise<{ id: string; path: string; clone: string }> {
    const { clone } = await addCodeRepo(f, 'web');
    const id = await f.issue({ title: 'done', state: 'done', repos: ['web'] });
    await syncNow(await f.b.context(), noSpawnSync);
    const cfg = LoopConfigSchema.parse({ ...f.cfg, repos: { web: { verify: ['true'] } } });
    const { snapshot } = await openSnapshot(await f.as('backstube'));
    const issue = snapshot.issues.get(id)?.data as Issue;
    await f.deps({ cfg }).workdirs.prepare({ issue, workflow: BUILTIN_WORKFLOWS.direct });
    return { id, path: join(f.paths.worktrees, 'web', id), clone };
  }

  test('an issue with a run on running keeps its worktree', async () => {
    const { id, path } = await doneWithWorktree();
    run(id, 'fake-none');
    await reap(deps());
    expect(existsSync(path)).toBe(true);
    expect(journal().filter((e) => e.action === 'cleanup')).toEqual([]);
  });

  test('an asker keeps its worktree while a triage session of its question reads there', async () => {
    const { id, path } = await doneWithWorktree();
    // Die Triage liest im Arbeitsverzeichnis des fragenden Issues (backstube.md §2.10.3).
    const question = await f.issue({
      title: 'Which flour?',
      assignee: 'bs-triage',
      type: 'decision',
      decision: { options: OPTIONS },
      props: [`backstube.asked_by=${id}`],
    });
    await syncNow(await f.b.context(), noSpawnSync);
    await syncNow(await f.as('backstube'), noSpawnSync);
    run(question, 'fake-none');

    await reap(deps());

    expect(existsSync(path)).toBe(true);
    expect(journal().filter((e) => e.action === 'cleanup')).toEqual([]);
  });

  test('an issue whose latest run still has a living session keeps its worktree', async () => {
    const { id, path } = await doneWithWorktree();
    const handle = await f.runtime.spawn(spec('a'));
    // Endete vor dem Fenster des Reapers: Er beendet die Gruppe nicht, sie lebt noch.
    run(id, handle, 'done', { ended_at: '2026-05-30T00:00:00.000Z' });
    const runtime = restarted();
    await reap(f.deps({ now: () => NOW, runtimes: { acp: runtime } }));
    expect(existsSync(path)).toBe(true);
    await f.runtime.kill(handle);
    await reap(f.deps({ now: () => NOW, runtimes: { acp: runtime } }));
    expect(existsSync(path)).toBe(false);
  });

  test('an unclear liveness keeps the worktree; a run without a known runtime does not', async () => {
    const { id, path } = await doneWithWorktree();
    run(id, 'fake-x', 'done', { ended_at: '2026-05-30T00:00:00.000Z' });
    const runtime: HarnessRuntime = {
      ...restarted(),
      alive: async () => {
        throw new BackeError('unexpected', 'ps failed');
      },
    };
    await reap(f.deps({ now: () => NOW, runtimes: { acp: runtime } }));
    expect(existsSync(path)).toBe(true);
    // Ohne Runtime für den Harness gibt es keine Session, die das Verzeichnis noch nutzt.
    await reap(f.deps({ now: () => NOW, runtimes: {} }));
    expect(existsSync(path)).toBe(false);
  });

  test('a cleanup that cannot succeed is tried once per engine', async () => {
    await addCodeRepo(f, 'web');
    const id = await f.issue({ title: 'done', state: 'done', repos: ['web'] });
    await syncNow(await f.b.context(), noSpawnSync);
    // Ein Verzeichnis, das kein Worktree ist: `cleanup` lässt es liegen.
    const path = join(f.paths.worktrees, 'web', id);
    await mkdir(path, { recursive: true });
    const d = deps();
    await reap(d);
    await reap(d);
    expect(existsSync(path)).toBe(true);
    expect(
      journal()
        .filter((e) => e.action === 'cleanup')
        .map((e) => e.status),
    ).toEqual(['started', 'succeeded']);
    // Eine neue Engine versucht es wieder.
    await reap(deps());
    expect(journal().filter((e) => e.action === 'cleanup')).toHaveLength(4);
  });
  test('a run that ended less than 60 s ago keeps the worktree (kill grace)', async () => {
    const { id, path } = await doneWithWorktree();
    run(id, 'fake-dead', 'done', { ended_at: new Date(NOW.getTime() - 30_000).toISOString() });
    await reap(deps());
    expect(existsSync(path)).toBe(true);
    await reap(f.deps({ now: () => new Date(NOW.getTime() + 31_000) }));
    expect(existsSync(path)).toBe(false);
  });

  test('a latest run without handle or harness does not hold the worktree', async () => {
    const { id, path } = await doneWithWorktree();
    const old = { ended_at: '2026-05-30T00:00:00.000Z' };
    const first = run(id, 'fake-x', 'done', old);
    const merge = run(id, 'fake-y', 'done', { ...old, started_at: '2026-05-30T00:00:01.000Z' });
    // Ohne Handle (nie gespawnt) bzw. ohne Harness (role: backstube) gibt es keine Session.
    f.db.prepare('UPDATE runs SET harness = NULL WHERE id = ?').run(merge.id);
    const other = await doneSecond();
    f.db.prepare('UPDATE runs SET handle = NULL WHERE id = ?').run(first.id);
    run(other.id, 'fake-z', 'done', old);
    f.db.prepare('UPDATE runs SET handle = NULL WHERE issue_id = ?').run(other.id);
    await reap(deps());
    expect(existsSync(path)).toBe(false);
    expect(existsSync(other.path)).toBe(false);
  });

  test('cancel, reopen, cancel: the worktree is cleaned again', async () => {
    const { clone } = await addCodeRepo(f, 'web');
    const owner = await f.b.context();
    const id = await f.issue({ title: 'c', state: 'cancelled', repos: ['web'] });
    await syncNow(owner, noSpawnSync);
    const cfg = LoopConfigSchema.parse({ ...f.cfg, repos: { web: { verify: ['true'] } } });
    const d = f.deps({ now: () => NOW, cfg });
    const backstube = await f.as('backstube');
    const path = join(f.paths.worktrees, 'web', id);
    const prepare = async () => {
      const { snapshot } = await openSnapshot(backstube);
      const issue = snapshot.issues.get(id)?.data as Issue;
      expect(await d.workdirs.prepare({ issue, workflow: BUILTIN_WORKFLOWS.direct })).toMatchObject(
        {
          cwd: path,
        },
      );
      await syncNow(backstube, noSpawnSync);
    };
    const move = async (to: string) => {
      await syncNow(owner, noSpawnSync);
      if (to === 'todo') await reopenIssue(owner, id, { to });
      else await moveIssue(owner, id, { to });
      await syncNow(owner, noSpawnSync);
      await syncNow(backstube, noSpawnSync);
    };

    await prepare();
    await reap(d);
    expect(existsSync(path)).toBe(false);
    expect(await hasBranch(clone, id)).toBe(true);

    await move('todo');
    await reap(d);
    await prepare();
    await move('cancelled');
    await reap(d);

    expect(existsSync(path)).toBe(false);
    expect(
      journal().filter((e) => e.action === 'cleanup' && e.status === 'succeeded'),
    ).toHaveLength(2);
  });

  test('the prepare failure counts of a finished issue are dropped', async () => {
    const done = await f.issue({ title: 'd', state: 'done' });
    const open = await f.issue({ title: 'o', state: 'in_progress' });
    await syncNow(await f.b.context(), noSpawnSync);
    const value = JSON.stringify({ count: 1, first: NOW.toISOString() });
    for (const id of [done, open, 'bk-unknown']) kvSet(f.db, `prepare_failures:${id}:build`, value);
    await reap(deps());
    expect(kvGet(f.db, `prepare_failures:${done}:build`)).toBeUndefined();
    expect(kvGet(f.db, `prepare_failures:${open}:build`)).toBe(value);
    expect(kvGet(f.db, 'prepare_failures:bk-unknown:build')).toBe(value);
  });
});
