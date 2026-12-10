import { type LoopFixture, loopFixture } from '../../test/helpers/loop.ts';
import type { ResolvedContext } from '../context/resolve.ts';
import { moveIssue } from '../services/issues.ts';
import { createProject } from '../services/projects.ts';
import { openSnapshot } from '../services/read.ts';
import { createSprint } from '../services/sprints.ts';
import { syncNow } from '../services/sync.ts';
import { insertRun, kvSet, setOrderState, updateRun } from './db/tables.ts';
import { buildSnapshot, goalSprintOf, type SnapshotDeps } from './snapshot.ts';

const noSpawn = { sleep: async () => {}, spawn: () => {} };

let f: LoopFixture;

beforeEach(async () => {
  f = await loopFixture({ script: () => ({ kind: 'hang' }) });
});

/** Owner pusht, die Rollen holen den Stand; kein Hintergrundprozess. */
async function syncAll(...roles: string[]): Promise<void> {
  await syncNow(await f.b.context(), noSpawn);
  for (const role of roles) await syncNow(await f.as(role), noSpawn);
}

function deps(over: Partial<SnapshotDeps> = {}): SnapshotDeps {
  return {
    db: f.db,
    cfg: f.cfg,
    runtimes: { acp: f.runtime },
    as: f.as,
    instanceStartedAt: '2026-01-01T00:00:00.000Z',
    activeJobs: new Set(),
    ...over,
  };
}

/** Wie `f.as(role)`, aber mit `sync.mode manual`: Writes bleiben lokal. */
async function _manual(role: string): Promise<ResolvedContext> {
  const ctx = await f.as(role);
  return {
    ...ctx,
    userConfig: {
      ...ctx.userConfig,
      backlogs: { ...ctx.userConfig.backlogs, [ctx.backlog.value]: { sync: { mode: 'manual' } } },
    },
  };
}

const run = (issue: string, handle: string | null, harness: string | null = 'fake') =>
  insertRun(f.db, {
    issue_id: issue,
    phase: 'build',
    slot: 'bs-w1',
    harness,
    cwd: '/x',
    handle,
    status: 'running',
    started_at: '2026-01-01T00:00:00.000Z',
    heartbeat_at: '2026-01-01T00:00:00.000Z',
  });

describe('buildSnapshot askSeen', () => {
  test('askSeen reads ask_seen keys, a broken value is empty', async () => {
    kvSet(f.db, 'ask_seen:bck-0000a', JSON.stringify(['bck-0000x', 'bck-0000y']));
    kvSet(f.db, 'ask_seen:bck-0000b', 'not json');
    kvSet(f.db, 'ask_seen:bck-0000c', '{"a":1}');
    kvSet(f.db, 'ask_seen:bck-0000d', JSON.stringify(['bck-0000x', 7]));
    kvSet(f.db, 'other:bck-0000e', '[]');
    await syncAll('backstube');

    const snap = await buildSnapshot(deps(), 1);

    expect([...snap.askSeen]).toEqual([
      ['bck-0000a', ['bck-0000x', 'bck-0000y']],
      ['bck-0000b', []],
      ['bck-0000c', []],
      ['bck-0000d', ['bck-0000x']],
    ]);
  });
});

describe('buildSnapshot stuckSeen', () => {
  test('stuckSeen reads stuck_seen of the loaded orders only', async () => {
    const one = f.order('sprint', 's1');
    const two = f.order('sprint', 's2');
    const gone = f.order('sprint', 's3');
    setOrderState(f.db, two, 'stuck');
    setOrderState(f.db, gone, 'stopped');
    kvSet(f.db, `stuck_seen:${two}`, '["bck-0000a"]');
    kvSet(f.db, `stuck_seen:${gone}`, 'h3');
    await syncAll('backstube');

    const snap = await buildSnapshot(deps(), 1);

    expect([...snap.stuckSeen]).toEqual([[two, ['bck-0000a']]]);
    expect(snap.orders.map((o) => o.id)).toEqual([one, two]);
  });
});

describe('buildSnapshot', () => {
  test('an issue order reaches open grandchildren below a done child', async () => {
    const top = await f.issue({ title: 'top' });
    const child = await f.issue({ title: 'child', parent: top });
    const grand = await f.issue({ title: 'grand', parent: child });
    await moveIssue(await f.b.context(), child, { to: 'done', force: true });
    const order = f.order('issue', top);
    await syncAll('backstube');

    const snap = await buildSnapshot(deps(), 1);

    expect([...(snap.orderIssues.get(order) ?? [])].sort()).toEqual([top, child, grand].sort());
  });

  test('sprint and project scopes include settled issues', async () => {
    const owner = await f.b.context();
    await createSprint(owner, { slug: 's1' });
    await createProject(owner, { path: 'p1' });
    const sp = await f.issue({ title: 'a', sprints: ['s1'] });
    const pr = await f.issue({ title: 'b', projects: ['p1'] });
    await moveIssue(owner, sp, { to: 'done' });
    await moveIssue(owner, pr, { to: 'cancelled' });
    const o1 = f.order('sprint', 's1');
    const o2 = f.order('project', 'p1');
    await syncAll('backstube');

    const snap = await buildSnapshot(deps(), 1);

    expect(snap.orderIssues.get(o1)).toEqual([sp]);
    expect(snap.orderIssues.get(o2)).toEqual([pr]);
  });

  test('a sprint order covers exactly the sprint issues, plus slot issues outside', async () => {
    for (const slug of ['s1', 's2']) await createSprint(await f.b.context(), { slug });
    const inSprint = await f.issue({ title: 'a', sprints: ['s1'] });
    const other = await f.issue({ title: 'b', sprints: ['s2'] });
    const slotIssue = await f.issue({ title: 'c', assignee: 'bs-w1' });
    const unrelated = await f.issue({ title: 'd' });
    const order = f.order('sprint', 's1');
    await syncAll('backstube');

    const snap = await buildSnapshot(deps(), 7);

    expect(snap.tick).toBe(7);
    expect(snap.instanceStartedAt).toBe('2026-01-01T00:00:00.000Z');
    expect(snap.orderIssues.get(order)).toEqual([inSprint]);
    expect([...snap.issues.keys()].sort()).toEqual([inSprint, slotIssue].sort());
    expect(snap.issues.has(other)).toBe(false);
    expect(snap.issues.has(unrelated)).toBe(false);
  });

  test('an issue order covers the issue and sub-issues of the second level', async () => {
    const top = await f.issue({ title: 'top' });
    const child = await f.issue({ title: 'child', parent: top });
    const grand = await f.issue({ title: 'grand', parent: child });
    const order = f.order('issue', top);
    await syncAll('backstube');

    const snap = await buildSnapshot(deps(), 1);

    expect([...(snap.orderIssues.get(order) ?? [])].sort()).toEqual([top, child, grand].sort());
  });

  test('a project order covers the project issues; finished orders are ignored', async () => {
    await createProject(await f.b.context(), { path: 'p1' });
    const a = await f.issue({ title: 'a', projects: ['p1'] });
    const done = f.order('project', 'p1');
    const stopped = f.order('sprint', 's9');
    setOrderState(f.db, stopped, 'stopped');
    await syncAll('backstube');

    const snap = await buildSnapshot(deps(), 1);

    expect(snap.orders.map((o) => o.id)).toEqual([done]);
    expect(snap.orderIssues.get(done)).toEqual([a]);
  });

  test('a dead handle, an unknown harness and a non-running run are not live', async () => {
    const issue = await f.issue({ title: 'x' });
    const alive = await f.runtime.spawn({
      run: 'r',
      issue,
      phase: 'build',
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
    const livingRun = run(issue, alive);
    const deadRun = run(issue, 'gone');
    const unknownHarness = run(issue, alive, 'nope');
    const noHandle = run(issue, null);
    const finished = run(issue, alive);
    updateRun(f.db, finished.id, { status: 'done' });
    await syncAll('backstube');

    const snap = await buildSnapshot(deps(), 1);

    expect(snap.live).toEqual(new Set([livingRun.id]));
    expect(snap.runs.map((r) => r.id).sort()).toEqual(
      [livingRun, deadRun, unknownHarness, noHandle, finished].map((r) => r.id).sort(),
    );
    expect((await buildSnapshot(deps({ runtimes: {} }), 2)).live.size).toBe(0);
  });

  test('unblockable keeps only observed issues', async () => {
    const blocker = await f.issue({ title: 'blocker', state: 'todo' });
    const watched = await f.issue({ title: 'w', state: 'todo', assignee: 'bs-w1' });
    const outside = await f.issue({ title: 'o', state: 'todo' });
    const owner = await f.b.context();
    for (const id of [watched, outside])
      await moveIssue(owner, id, { to: 'blocked', blockedBy: [blocker] });
    await moveIssue(owner, blocker, { to: 'done' });
    await syncAll('backstube');

    const snap = await buildSnapshot(deps(), 1);

    expect(snap.unblockable).toEqual(new Set([watched]));
    expect(snap.issues.has(outside)).toBe(false);
  });

  test('blockers holds the blocked_by targets of observed issues, from the same read', async () => {
    const decision = await f.issue({ title: 'decision', state: 'todo' });
    const other = await f.issue({ title: 'other', state: 'todo' });
    const watched = await f.issue({ title: 'w', state: 'todo', assignee: 'bs-w1' });
    const outside = await f.issue({ title: 'o', state: 'todo' });
    const owner = await f.b.context();
    await moveIssue(owner, watched, { to: 'blocked', blockedBy: [decision] });
    await moveIssue(owner, outside, { to: 'blocked', blockedBy: [other] });
    await moveIssue(owner, decision, { to: 'done' });
    await syncAll('backstube');

    const snap = await buildSnapshot(deps(), 1);

    expect([...snap.blockers.keys()]).toEqual([decision]);
    expect(snap.blockers.get(decision)?.state).toBe('done');
    expect(snap.blockers.get(decision)?.creator).toBe(f.b.handle);
  });

  test('blockers also holds the depends_on targets of observed issues', async () => {
    const target = await f.issue({ title: 'target', state: 'todo' });
    const watched = await f.issue({
      title: 'w',
      state: 'todo',
      assignee: 'bs-w1',
      deps: [target],
    });
    await syncAll('backstube');

    const snap = await buildSnapshot(deps(), 1);

    expect(snap.issues.has(watched)).toBe(true);
    expect(snap.blockers.get(target)?.title).toBe('target');
  });

  test('blockers also holds the parent of an observed issue', async () => {
    const parent = await f.issue({ title: 'parent', state: 'todo' });
    await f.issue({ title: 'child', state: 'todo', assignee: 'bs-w1', parent });
    await syncAll('backstube');

    const snap = await buildSnapshot(deps(), 1);

    expect(snap.blockers.get(parent)?.title).toBe('parent');
  });

  test('parts holds the sub-issues of observed issues from the whole backlog, not only the scope', async () => {
    for (const slug of ['s1', 's2']) await createSprint(await f.b.context(), { slug });
    const parent = await f.issue({ title: 'p', sprints: ['s1'] });
    const inside = await f.issue({ title: 'in', sprints: ['s1'], parent });
    const outside = await f.issue({ title: 'out', sprints: ['s2'], parent });
    const unobserved = await f.issue({ title: 'u', sprints: ['s2'] });
    await f.issue({ title: 'u1', sprints: ['s2'], parent: unobserved });
    f.order('sprint', 's1');
    await syncAll('backstube');

    const snap = await buildSnapshot(deps(), 1);

    expect(snap.issues.has(outside)).toBe(false);
    expect((snap.parts.get(parent) ?? []).map((i) => i.id).sort()).toEqual(
      [inside, outside].sort(),
    );
    expect(snap.parts.has(unobserved)).toBe(false);
    expect(snap.parts.has(inside)).toBe(false);
  });

  test('paused defaults, parses and survives garbage', async () => {
    await syncAll('backstube');
    expect((await buildSnapshot(deps(), 1)).paused).toEqual({ all: false, repos: [] });
    kvSet(f.db, 'paused', JSON.stringify({ all: true, repos: ['r', 3] }));
    expect((await buildSnapshot(deps(), 2)).paused).toEqual({ all: true, repos: ['r'] });
    kvSet(f.db, 'paused', '{kaputt');
    expect((await buildSnapshot(deps(), 3)).paused).toEqual({ all: false, repos: [] });
    kvSet(f.db, 'paused', '{}');
    expect((await buildSnapshot(deps(), 4)).paused).toEqual({ all: false, repos: [] });
  });

  test('merge jobs, failures and active jobs pass through', async () => {
    const id = await f.issue({ title: 'x', assignee: 'bs-w1' });
    await syncAll('backstube');
    const { insertFailure, insertMergeJob } = await import('./db/tables.ts');
    const job = insertMergeJob(f.db, { issue_id: id, repo: 'r', target: 'main', branch: 'b' });
    insertFailure(f.db, { issue_id: id, round: 1, kind: 'conflict', fingerprint: 'fp' });

    const snap = await buildSnapshot(deps({ activeJobs: new Set([job.id]) }), 1);

    expect(snap.mergeJobs.map((j) => j.id)).toEqual([job.id]);
    expect(snap.failures.map((x) => x.fingerprint)).toEqual(['fp']);
    expect(snap.activeJobs).toEqual(new Set([job.id]));
  });

  test('the issue of an open revert job is observed without order or role; a settled one is not', async () => {
    const open = await f.issue({ title: 'reverting', state: 'done' });
    const settled = await f.issue({ title: 'reverted', state: 'done' });
    const plain = await f.issue({ title: 'merge job', state: 'done' });
    await syncAll('backstube');
    const { insertMergeJob } = await import('./db/tables.ts');
    const at = { repo: 'r', target: 'default', branch: 'a'.repeat(40) };
    insertMergeJob(f.db, { issue_id: open, kind: 'revert', ...at });
    insertMergeJob(f.db, { issue_id: settled, kind: 'revert', status: 'merged', ...at });
    insertMergeJob(f.db, { issue_id: plain, ...at });

    const snap = await buildSnapshot(deps(), 1);

    expect([...snap.issues.keys()]).toEqual([open]);
  });
});

describe('buildSnapshot and the triage (backstube.md §2.10.3)', () => {
  test('triageAttempts reads triage_attempts keys; a broken value counts as none', async () => {
    kvSet(f.db, 'triage_attempts:bck-0000a', '2');
    kvSet(f.db, 'triage_attempts:bck-0000b', 'zwei');
    await syncAll('backstube');

    const snap = await buildSnapshot(deps(), 1);

    expect([...snap.triageAttempts]).toEqual([
      ['bck-0000a', 2],
      ['bck-0000b', 0],
    ]);
  });

  test('askedMs reads asked_ms keys; a broken value counts as none (rueckfragen.md §2.4)', async () => {
    kvSet(f.db, 'asked_ms:bs-bck-0000a-build-1', '6000000');
    kvSet(f.db, 'asked_ms:bs-bck-0000b-build-1', 'lang');
    await syncAll('backstube');

    const snap = await buildSnapshot(deps(), 1);

    expect([...snap.askedMs]).toEqual([
      ['bs-bck-0000a-build-1', 6_000_000],
      ['bs-bck-0000b-build-1', 0],
    ]);
  });

  test('the question of a running triage run stays observed after it went to the human', async () => {
    const escalated = await f.issue({ title: 'escalated', assignee: 'spw' });
    const answered = await f.issue({ title: 'answered', assignee: 'spw' });
    await syncAll('backstube');
    const triage = (issue: string, status: 'running' | 'done') =>
      insertRun(f.db, {
        issue_id: issue,
        phase: 'triage',
        slot: 'bs-triage',
        harness: 'fake',
        cwd: '/x',
        handle: 'h',
        status,
        started_at: '2026-01-01T00:00:00.000Z',
        heartbeat_at: '2026-01-01T00:00:00.000Z',
      });
    triage(escalated, 'running');
    triage(answered, 'done');

    const snap = await buildSnapshot(deps(), 1);

    expect([...snap.issues.keys()]).toEqual([escalated]);
  });
});

describe('stuck_seen of an older version', () => {
  test('a hash instead of a list counts as nothing seen', async () => {
    const order = f.order('sprint', 's1');
    kvSet(f.db, `stuck_seen:${order}`, 'a'.repeat(64));
    await syncAll('backstube');
    expect((await buildSnapshot(deps(), 1)).stuckSeen.get(order)).toEqual([]);
  });
});

describe('goalSprintOf (backstube.md §2.8)', () => {
  /** Der Sprint, den eine Session für `id` genannt bekäme, aus dem Stand von `backstube`. */
  async function goal(id: string): Promise<string | undefined> {
    await syncAll('backstube');
    const ctx = await f.as('backstube');
    const { snapshot } = await openSnapshot(ctx);
    return goalSprintOf(ctx, f.db, snapshot, id);
  }

  test('a sprint order names its sprint when the sprint has a goal', async () => {
    await createSprint(await f.b.context(), { slug: 's1', body: 'Ziel.' });
    const id = await f.issue({ title: 'a', sprints: ['s1'] });
    f.order('sprint', 's1');
    expect(await goal(id)).toBe('s1');
  });

  test.each(['', ' \n'])('a sprint whose goal is %j is not named', async (body) => {
    await createSprint(await f.b.context(), { slug: 's1', body });
    const id = await f.issue({ title: 'a', sprints: ['s1'] });
    f.order('sprint', 's1');
    expect(await goal(id)).toBeUndefined();
  });

  test('a sprint order on a sprint that does not exist names nothing', async () => {
    const id = await f.issue({ title: 'a' });
    f.order('sprint', 'ghost');
    expect(await goal(id)).toBeUndefined();
  });

  test('an issue order names no sprint, even when the issue belongs to one with a goal', async () => {
    await createSprint(await f.b.context(), { slug: 's1', body: 'Ziel.' });
    const id = await f.issue({ title: 'a', sprints: ['s1'] });
    f.order('issue', id);
    expect(await goal(id)).toBeUndefined();
  });

  test('the older order decides: an issue order before the sprint order names no sprint', async () => {
    await createSprint(await f.b.context(), { slug: 's1', body: 'Ziel.' });
    const id = await f.issue({ title: 'a', sprints: ['s1'] });
    const other = await f.issue({ title: 'b', sprints: ['s1'] });
    f.order('issue', id);
    f.order('sprint', 's1');
    expect(await goal(id)).toBeUndefined();
    expect(await goal(other)).toBe('s1');
  });

  test('an issue outside every order names no sprint', async () => {
    await createSprint(await f.b.context(), { slug: 's1', body: 'Ziel.' });
    const id = await f.issue({ title: 'a', sprints: ['s1'] });
    expect(await goal(id)).toBeUndefined();
  });
});
