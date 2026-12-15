import { existsSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { type LoopFixture, loopFixture } from '../../test/helpers/loop.ts';
import { OPTIONS } from '../../test/helpers/loop-arbitraries.ts';
import type { ResolvedContext } from '../context/resolve.ts';
import { createIssue, decideIssue, moveIssue } from '../services/issues.ts';
import { createProject } from '../services/projects.ts';
import { openSnapshot, requireRoot } from '../services/read.ts';
import { createSprint } from '../services/sprints.ts';
import { syncNow } from '../services/sync.ts';
import { loadSnapshot } from '../store/snapshot.ts';
import { splitApprovalTitle } from './backlog-texts.ts';
import { MIGRATIONS } from './db/schema.ts';
import {
  endShift,
  insertFailure,
  insertMergeJob,
  insertOrder,
  insertRun,
  insertShift,
  insertShiftIssue,
  insertStepEvent,
  kvSet,
  setOrderState,
  setShiftIssueSettled,
  updateMergeJob,
  updateRun,
} from './db/tables.ts';
import { startEngine } from './engine.ts';
import {
  readJournalPage,
  readJournalSince,
  readLoopInstance,
  readLoopState,
  readQueues,
} from './read-model.ts';
import { BUILTIN_WORKFLOWS } from './workflows.ts';

// Durchreichender Spy: Ob das Lesemodell das Backlog selbst lädt, zeigen seine Aufrufe, auch die
// über `listIssues` in `orderScope`.
vi.mock('../services/read.ts', async (original) => {
  const mod = await original<typeof import('../services/read.ts')>();
  return { ...mod, openSnapshot: vi.fn(mod.openSnapshot) };
});

const noSpawn = { sleep: async () => {}, spawn: () => {} };
/** Die Instanz-Prüfung ohne Boot-Grenze: Die Testuhr liegt vor dem echten Boot. */
const lock = { bootTime: 0 };

let f: LoopFixture;
let owner: ResolvedContext;
let backlog: string;

beforeEach(async () => {
  f = await loopFixture({ slots: ['bs-w1'], script: () => ({ kind: 'hang' }) });
  owner = await f.b.context();
  backlog = owner.backlog.value as string;
});

/** Der Owner pusht, die genannten Rollen holen den Stand, der Owner holt ihre Writes. */
async function syncAll(...roles: string[]): Promise<void> {
  await syncNow(owner, noSpawn);
  for (const role of roles) await syncNow(await f.as(role), noSpawn);
  await syncNow(owner, noSpawn);
}

const read = () => readLoopState({ homes: f.b.homes, backlog, ctx: owner, lock });

/** Ein Issue, das die Backstube als Entscheidung angelegt hat (`creator: backstube`). */
async function backstubeDecision(): Promise<string> {
  await syncAll('backstube');
  const { id } = await createIssue(await f.as('backstube'), {
    title: 'decision',
    state: 'todo',
    type: 'decision',
    decision: { options: OPTIONS },
  });
  await syncAll('backstube');
  return id as string;
}

describe('readLoopState', () => {
  test('is undefined without config.jsonc', async () => {
    expect(await readLoopState({ homes: f.b.homes, backlog: 'elsewhere', ctx: owner })).toBe(
      undefined,
    );
  });

  test('without state.db yields empty lists and creates no file', async () => {
    f.db.close();
    for (const suffix of ['', '-wal', '-shm']) await rm(f.paths.stateDb + suffix, { force: true });
    await f.issue({ title: 'x', assignee: 'bs-w1', state: 'in_progress' });
    await syncAll();

    const state = await read();

    expect(existsSync(f.paths.stateDb)).toBe(false);
    expect(state).toMatchObject({
      instance: { running: false, host: null, pid: null, last_tick: null },
      paused: { all: false, repos: [] },
      orders: [],
      runs: [],
      rounds: [],
      queues: [],
    });
    expect(state?.slots).toEqual([
      { handle: 'bs-w1', role: 'slot' },
      { handle: 'bs-review', role: 'reviewer' },
      { handle: 'bs-triage', role: 'triage' },
    ]);
    expect(state?.scope).toHaveLength(1);
  });

  test('orders count open and settled issues over their scope from the backlog', async () => {
    const parent = await f.issue({ title: 'parent', state: 'todo' });
    const a = await createIssue(owner, { title: 'a', parent, state: 'todo' });
    const b = await createIssue(owner, { title: 'b', parent, state: 'todo' });
    const c = await createIssue(owner, { title: 'c', parent, state: 'todo' });
    await moveIssue(owner, b.id as string, { to: 'done' });
    await moveIssue(owner, c.id as string, { to: 'cancelled' });
    expect(a.id).toBeDefined();
    const id = f.order('issue', parent);
    const finished = f.order('issue', b.id as string);
    setOrderState(f.db, finished, 'done');
    await syncAll();

    const state = await read();

    expect(state?.orders).toEqual([
      {
        id,
        kind: 'issue',
        ref: parent,
        state: 'active',
        open: 2,
        done: 2,
        issues: [parent, a.id, b.id, c.id].sort(),
      },
      { id: finished, kind: 'issue', ref: b.id, state: 'done', open: 0, done: 1, issues: [b.id] },
    ]);
    // Der Umfang des aktiven Auftrags umfasst auch erledigte und abgebrochene Issues.
    expect(state?.scope).toEqual([parent, a.id, b.id, c.id].sort());
  });

  test('scope adds issues assigned to a role', async () => {
    const mine = await f.issue({ title: 'mine', assignee: 'bs-review', state: 'review' });
    await f.issue({ title: 'foreign', state: 'todo' });
    await syncAll();

    expect((await read())?.scope).toEqual([mine]);
  });

  test('escalated: blocked on an open decision created by backstube', async () => {
    const decision = await backstubeDecision();
    const id = await f.issue({ title: 'w', state: 'todo', assignee: 'bs-w1' });
    await moveIssue(owner, id, { to: 'blocked', blockedBy: [decision] });
    await syncAll();

    expect((await read())?.attention).toEqual([
      expect.objectContaining({ issue: id, kind: 'escalated', decision }),
    ]);
  });

  test('a question still open at the triage does not need the human yet (rueckfragen.md §2.11.4)', async () => {
    const id = await f.issue({ title: 'w', state: 'todo', assignee: 'bs-w1' });
    const question = await f.issue({
      title: 'Which flour?',
      state: 'todo',
      assignee: 'bs-triage',
      type: 'decision',
      decision: { options: OPTIONS },
      props: [`backstube.asked_by=${id}`],
    });
    await moveIssue(owner, id, { to: 'blocked', blockedBy: [question] });
    await syncAll();

    expect((await read())?.attention).toEqual([]);
  });

  test('without triage (triage: null) the same open question waits for the human', async () => {
    const raw = JSON.parse(await readFile(f.paths.config, 'utf8'));
    await writeFile(f.paths.config, JSON.stringify({ ...raw, triage: null }));
    const id = await f.issue({ title: 'w', state: 'todo', assignee: 'bs-w1' });
    const question = await f.issue({
      title: 'Which flour?',
      state: 'todo',
      assignee: 'bs-triage',
      type: 'decision',
      decision: { options: OPTIONS },
      props: [`backstube.asked_by=${id}`],
    });
    await moveIssue(owner, id, { to: 'blocked', blockedBy: [question] });
    await syncAll();

    expect((await read())?.attention).toEqual([
      expect.objectContaining({ issue: id, kind: 'decision', decision: question }),
    ]);
  });

  test('the proposal approval of the Backstube is a decision, not an escalation', async () => {
    const id = await f.issue({ title: 'w', state: 'todo', assignee: 'bs-w1' });
    await syncAll('backstube');
    const { id: decision } = await createIssue(await f.as('backstube'), {
      title: 'Approve proposal docs/proposals/x.md?',
      state: 'todo',
      type: 'decision',
      decision: { options: OPTIONS },
      props: ['backstube.proposal=docs/proposals/x.md'],
    });
    await syncAll('backstube');
    await moveIssue(owner, id, { to: 'blocked', blockedBy: [decision as string] });
    await syncAll('backstube');

    expect((await read())?.attention).toEqual([
      {
        issue: id,
        kind: 'decision',
        reason: `Waiting for proposal approval ${decision}`,
        decision,
        decision_title: 'Approve proposal docs/proposals/x.md?',
      },
    ]);
  });

  test('the split approval of the Backstube is a decision, not an escalation', async () => {
    const id = await f.issue({ title: 'w', state: 'todo', assignee: 'bs-w1' });
    await syncAll('backstube');
    const { id: decision } = await createIssue(await f.as('backstube'), {
      title: splitApprovalTitle(id),
      state: 'todo',
      type: 'decision',
      decision: { options: OPTIONS },
      props: [`backstube.asked_by=${id}`],
    });
    await syncAll('backstube');
    await moveIssue(owner, id, { to: 'blocked', blockedBy: [decision as string] });
    await syncAll('backstube');

    expect((await read())?.attention).toEqual([
      {
        issue: id,
        kind: 'decision',
        reason: `Waiting for split approval ${decision}`,
        decision,
        decision_title: splitApprovalTitle(id),
      },
    ]);
  });

  test('any decision of the Backstube with asked_by is a decision, not an escalation', async () => {
    const id = await f.issue({ title: 'w', state: 'todo', assignee: 'bs-w1' });
    await syncAll('backstube');
    const { id: decision } = await createIssue(await f.as('backstube'), {
      title: 'Which way?',
      state: 'todo',
      type: 'decision',
      decision: { options: OPTIONS },
      props: [`backstube.asked_by=${id}`],
    });
    await syncAll('backstube');
    await moveIssue(owner, id, { to: 'blocked', blockedBy: [decision as string] });
    await syncAll('backstube');

    expect((await read())?.attention).toEqual([
      expect.objectContaining({ issue: id, kind: 'decision' }),
    ]);
  });

  test('decision: blocked on an open decision of someone else, naming it', async () => {
    const decision = await f.issue({
      title: 'decision',
      state: 'todo',
      type: 'decision',
      decision: { options: OPTIONS },
    });
    const id = await f.issue({ title: 'w', state: 'todo', assignee: 'bs-w1' });
    await moveIssue(owner, id, { to: 'blocked', blockedBy: [decision] });
    await syncAll();

    expect((await read())?.attention).toEqual([
      expect.objectContaining({
        issue: id,
        kind: 'decision',
        decision,
        decision_title: 'decision',
      }),
    ]);
  });

  test('a vetoed decision its asker does not wait on stands at the asker, settled or on hold', async () => {
    const done = await f.issue({ title: 'done', state: 'done' });
    const held = await f.issue({ title: 'held', state: 'todo', assignee: 'bs-w1' });
    await moveIssue(owner, held, { to: 'on_hold' });
    const vetoed = (by: string, title: string) =>
      f.issue({
        title,
        state: 'todo',
        assignee: 'spw',
        type: 'decision',
        decision: { options: OPTIONS },
        props: [`backstube.asked_by=${by}`, 'backstube.vetoed:=true'],
      });
    const late = await vetoed(done, 'Rye after all?');
    const paused = await vetoed(held, 'Wheat after all?');
    // Beantwortet steht sie nirgends mehr.
    const answered = await vetoed(done, 'Answered');
    await decideIssue(owner, answered, { choice: ['a'] });
    await syncAll();

    const attention = (await read())?.attention ?? [];
    expect(attention).toContainEqual({
      issue: done,
      kind: 'decision',
      reason: `Waiting for vetoed decision ${late}`,
      decision: late,
      decision_title: 'Rye after all?',
    });
    expect(attention).toContainEqual(
      expect.objectContaining({ issue: held, kind: 'decision', decision: paused }),
    );
    expect(attention.map((a) => a.decision)).not.toContain(answered);
  });

  test('a vetoed decision its asker waits on appears once', async () => {
    const id = await f.issue({ title: 'w', state: 'todo', assignee: 'bs-w1' });
    const decision = await f.issue({
      title: 'Again?',
      state: 'todo',
      assignee: 'spw',
      type: 'decision',
      decision: { options: OPTIONS },
      props: [`backstube.asked_by=${id}`, 'backstube.vetoed:=true'],
    });
    await moveIssue(owner, id, { to: 'blocked', blockedBy: [decision] });
    await syncAll();

    expect((await read())?.attention).toEqual([
      expect.objectContaining({ issue: id, kind: 'decision', decision }),
    ]);
  });

  test('triaged lists the questions the triage answered or ruled invalid', async () => {
    const id = await f.issue({ title: 'w', state: 'todo', assignee: 'bs-w1' });
    const question = (title: string, props: string[], multi = false) =>
      f.issue({
        title,
        state: 'todo',
        assignee: 'bs-triage',
        type: 'decision',
        decision: multi ? { options: OPTIONS, multi: true as const } : { options: OPTIONS },
        props,
      });
    const asked = await question('Round how?', [
      'backstube.route=answered',
      `backstube.asked_by=${id}`,
    ]);
    const both = await question('Which ones?', ['backstube.route=answered'], true);
    await syncAll('bs-triage');
    const triage = await f.as('bs-triage');
    await decideIssue(triage, asked, { choice: ['b'] });
    await decideIssue(triage, both, { choice: ['a', 'b'] });
    await syncAll('bs-triage');
    await question('still open', []);
    // Ohne Typ zählt eine Frage nicht mehr, auch nicht mit `props.kind` (rueckfragen.md §2.11.4).
    const untyped = await f.issue({
      title: 'untyped',
      state: 'todo',
      props: ['kind=question', 'backstube.route=answered'],
    });
    await moveIssue(owner, untyped, { to: 'done' });
    await syncAll();

    const triaged = (await read())?.triaged ?? [];
    expect(triaged).toHaveLength(2);
    expect(triaged).toContainEqual(
      expect.objectContaining({
        id: asked,
        title: 'Round how?',
        route: 'answered',
        chosen: 'b',
        chosen_title: 'B',
        asked_by: id,
      }),
    );
    expect(triaged).toContainEqual(
      expect.objectContaining({ id: both, chosen: ['a', 'b'], chosen_title: ['A', 'B'] }),
    );
  });

  test('a blocker that is not a decision, or already done, raises nothing', async () => {
    const plain = await f.issue({ title: 'plain', state: 'todo' });
    const answered = await f.issue({
      title: 'answered',
      state: 'todo',
      type: 'decision',
      decision: { options: OPTIONS },
    });
    const a = await f.issue({ title: 'a', state: 'todo', assignee: 'bs-w1' });
    const b = await f.issue({ title: 'b', state: 'todo', assignee: 'bs-w1' });
    await moveIssue(owner, a, { to: 'blocked', blockedBy: [plain] });
    await moveIssue(owner, b, { to: 'blocked', blockedBy: [answered] });
    await decideIssue(owner, answered, { choice: ['a'] });
    await syncAll();

    expect((await read())?.attention).toEqual([]);
  });

  test('stalled: backstube.status is stalled', async () => {
    const id = await f.issue({
      title: 's',
      state: 'in_progress',
      assignee: 'bs-w1',
      props: ['backstube.status=stalled'],
    });
    await syncAll();

    expect((await read())?.attention).toEqual([
      expect.objectContaining({ issue: id, kind: 'stalled' }),
    ]);
  });

  test('on_hold: a held issue in scope', async () => {
    const id = await f.issue({ title: 'h', state: 'todo', assignee: 'bs-w1' });
    await moveIssue(owner, id, { to: 'on_hold' });
    await syncAll();

    expect((await read())?.attention).toEqual([
      expect.objectContaining({ issue: id, kind: 'on_hold' }),
    ]);
  });

  test('allowlist: a failed phase whose last run hit the allowlist, with the requests', async () => {
    // Ablehnen kann nur eine eigene Allowlist, die Vorgabe erlaubt alles außer der Sperrliste.
    const raw = JSON.parse(await readFile(f.paths.config, 'utf8'));
    await writeFile(
      f.paths.config,
      JSON.stringify({ ...raw, harnesses: { fake: { ...raw.harnesses.fake, allow: ['read'] } } }),
    );
    const id = await f.issue({
      title: 'w',
      state: 'in_progress',
      assignee: 'bs-w1',
      props: ['backstube.workflow=direct', 'backstube.phase=build', 'backstube.status=failed'],
    });
    await syncAll();
    const r = insertRun(f.db, {
      issue_id: id,
      phase: 'build',
      slot: 'bs-w1',
      harness: 'fake',
      cwd: '/x',
      handle: 'h1',
      status: 'failed',
      started_at: '2026-06-01T10:00:00.000Z',
      heartbeat_at: '2026-06-01T10:00:00.000Z',
    });
    insertStepEvent(f.db, {
      tick: 1,
      action: 'permission',
      rule: 'runtime',
      status: 'skipped',
      run_id: r.id,
      issue_id: id,
      payload_json: JSON.stringify({
        view: { kind: 'execute', command: 'npm test', paths: [] },
        reason: 'not_listed',
      }),
    });

    expect((await read())?.attention).toEqual([
      {
        issue: id,
        kind: 'allowlist',
        reason: 'Rejected by the allowlist: npm test',
        commands: ['npm test'],
      },
    ]);
  });

  test('a settled issue in scope raises no attention', async () => {
    const id = await f.issue({
      title: 'd',
      state: 'todo',
      assignee: 'bs-w1',
      props: ['backstube.status=stalled'],
    });
    await moveIssue(owner, id, { to: 'cancelled' });
    await syncAll();

    expect((await read())?.attention).toEqual([]);
  });

  test('slots, runs and rounds come from state.db', async () => {
    const id = await f.issue({ title: 'w', state: 'in_progress', assignee: 'bs-w1' });
    const outside = await f.issue({ title: 'outside', state: 'todo' });
    await syncAll();
    const base = {
      slot: 'bs-w1',
      harness: 'fake',
      cwd: '/x',
      started_at: '2026-06-01T10:00:00.000Z',
      heartbeat_at: '2026-06-01T10:00:00.000Z',
    };
    const old = insertRun(f.db, {
      ...base,
      issue_id: id,
      phase: 'build',
      handle: 'h1',
      status: 'running',
    });
    updateRun(f.db, old.id, { status: 'done', ended_at: '2026-06-01T10:05:00.000Z' });
    const live = insertRun(f.db, {
      ...base,
      issue_id: id,
      phase: 'review',
      handle: 'h2',
      status: 'running',
      started_at: '2026-06-01T10:06:00.000Z',
    });
    insertRun(f.db, { ...base, issue_id: outside, phase: 'build', handle: 'h3', status: 'done' });
    const job = insertMergeJob(f.db, { issue_id: id, repo: 'app', target: 'main', branch: 'b' });
    insertFailure(f.db, {
      issue_id: id,
      round: 1,
      kind: 'conflict',
      fingerprint: 'fp',
      feedback: 'fix it',
      merge_job_id: job.id,
    });
    insertFailure(f.db, { issue_id: id, round: 2, kind: 'verify_failed', fingerprint: 'fq' });
    insertFailure(f.db, { issue_id: outside, round: 1, kind: 'conflict', fingerprint: 'zz' });

    const state = await read();

    expect(state?.slots[0]).toEqual({
      handle: 'bs-w1',
      role: 'slot',
      issue: id,
      phase: 'review',
      run: live.id,
    });
    expect(state?.runs.map((r) => r.id)).toEqual([old.id, live.id]);
    expect(state?.runs[0]).toMatchObject({ status: 'done', ended_at: '2026-06-01T10:05:00.000Z' });
    expect(state?.runs[1]).not.toHaveProperty('ended_at');
    // Die Runde nennt den Merge-Job, dessen Versuch sie auslöste; eine Runde aus einem Konflikt
    // beim frischen Stand hat keinen.
    expect(state?.rounds).toEqual([
      expect.objectContaining({
        issue: id,
        round: 1,
        kind: 'conflict',
        feedback: 'fix it',
        merge_job: job.id,
      }),
      expect.objectContaining({ issue: id, round: 2, kind: 'verify_failed' }),
    ]);
    expect(state?.rounds[1]).not.toHaveProperty('feedback');
    expect(state?.rounds[1]).not.toHaveProperty('merge_job');
  });

  test('an asking run ends its live window at asking_until; a resumed run names its parked one (rueckfragen.md §2.10)', async () => {
    const id = await f.issue({ title: 'w', state: 'in_progress', assignee: 'bs-w1' });
    await syncAll();
    const base = {
      issue_id: id,
      phase: 'build',
      slot: 'bs-w1',
      harness: 'fake',
      cwd: '/x',
      started_at: '2026-06-01T10:00:00.000Z',
      heartbeat_at: '2026-06-01T10:00:00.000Z',
    };
    const parked = insertRun(f.db, { ...base, handle: 'h1', status: 'running' });
    updateRun(f.db, parked.id, { status: 'parked', ended_at: '2026-06-01T12:00:00.000Z' });
    const asking = insertRun(f.db, {
      ...base,
      handle: 'h2',
      status: 'running',
      started_at: '2026-06-01T13:00:00.000Z',
      resumed_from: parked.id,
      asking_since: '2026-06-01T13:30:00.000Z',
    });

    const runs = (await read())?.runs;

    // `questions.live_wait_min` ist im Fixture der Default, 120 Minuten.
    expect(runs?.find((r) => r.id === asking.id)).toMatchObject({
      status: 'running',
      asking_until: '2026-06-01T15:30:00.000Z',
      resumed_from: parked.id,
    });
    const first = runs?.find((r) => r.id === parked.id);
    expect(first).toMatchObject({ status: 'parked' });
    expect(first).not.toHaveProperty('asking_until');
    expect(first).not.toHaveProperty('resumed_from');

    // Nur ein laufender Run fragt (`isAsking`): Eine beendete Zeile mit stehengebliebenem
    // `asking_since` hat kein Live-Fenster.
    const ended = insertRun(f.db, {
      ...base,
      handle: 'h3',
      status: 'killed',
      asking_since: '2026-06-01T13:30:00.000Z',
    });
    expect((await read())?.runs.find((r) => r.id === ended.id)).not.toHaveProperty('asking_until');
  });

  test('queues group merge jobs by repo and target', async () => {
    const id = await f.issue({ title: 'w', state: 'in_progress', assignee: 'bs-w1' });
    await syncAll();
    const job = (repo: string, target: string) =>
      insertMergeJob(f.db, { issue_id: id, repo, target, branch: 'b' });
    const merged = job('app', 'main');
    updateMergeJob(
      f.db,
      merged.id,
      { status: 'merged', new_sha: 'abc' },
      new Date('2026-06-01T10:00:00Z'),
    );
    const running = job('app', 'main');
    updateMergeJob(f.db, running.id, {
      status: 'running',
      step: 'verify',
      base_sha: 'b0',
      started_at: '2026-06-01T11:00:00.000Z',
      verify_started_at: '2026-06-01T11:01:00.000Z',
    });
    const pending = job('app', 'main');
    const other = job('lib', 'dev');
    kvSet(f.db, 'paused', JSON.stringify({ all: false, repos: ['lib'] }));

    const state = await read();

    expect(state?.paused).toEqual({ all: false, repos: ['lib'] });
    expect(state?.queues).toEqual([
      {
        repo: 'app',
        target: 'main',
        paused: false,
        running: {
          issue: id,
          kind: 'issue',
          step: 'verify',
          base_sha: 'b0',
          started_at: '2026-06-01T11:00:00.000Z',
          verify_started_at: '2026-06-01T11:01:00.000Z',
        },
        pending: [{ id: pending.id, issue: id, kind: 'issue' }],
        last_merge: { issue: id, new_sha: 'abc', updated_at: '2026-06-01T10:00:00.000Z' },
      },
      {
        repo: 'lib',
        target: 'dev',
        paused: true,
        pending: [{ id: other.id, issue: id, kind: 'issue' }],
      },
    ]);
  });

  test('reads all tables from one snapshot while the engine commits in between', async () => {
    const id = await f.issue({ title: 'w', state: 'in_progress', assignee: 'bs-w1' });
    await syncAll();
    kvSet(f.db, 'last_tick', 'T1');

    const state = await readLoopState({
      homes: f.b.homes,
      backlog,
      ctx: owner,
      lock,
      afterFirstRead: () => {
        insertRun(f.db, {
          issue_id: id,
          phase: 'build',
          slot: 'bs-w1',
          harness: 'fake',
          cwd: '/x',
          handle: 'h',
          status: 'running',
          started_at: '2026-06-01T10:00:00.000Z',
          heartbeat_at: '2026-06-01T10:00:00.000Z',
        });
        kvSet(f.db, 'last_tick', 'T2');
      },
    });

    expect(state?.instance.last_tick).toBe('T1');
    expect(state?.runs).toEqual([]);
    expect(state?.slots[0]).toEqual({ handle: 'bs-w1', role: 'slot' });
    expect((await read())?.instance.last_tick).toBe('T2');
  });

  test('without triage (triage: null) the triage identity has no slot entry', async () => {
    const raw = JSON.parse(await readFile(f.paths.config, 'utf8'));
    await writeFile(f.paths.config, JSON.stringify({ ...raw, triage: null }));
    expect((await read())?.slots.map((s) => s.role)).not.toContain('triage');
  });

  test('the default triage identity gets a slot entry with role triage', async () => {
    const id = await f.issue({ title: 't', state: 'todo' });
    await syncAll();
    insertRun(f.db, {
      issue_id: id,
      phase: 'triage',
      slot: 'bs-triage',
      harness: 'fake',
      cwd: '/x',
      handle: 'h',
      status: 'running',
      started_at: '2026-06-01T10:00:00.000Z',
      heartbeat_at: '2026-06-01T10:00:00.000Z',
    });

    expect((await read())?.slots.at(-1)).toMatchObject({
      handle: 'bs-triage',
      role: 'triage',
      issue: id,
      phase: 'triage',
    });
  });

  describe('shifts', () => {
    const T0 = '2026-06-01T08:00:00.000Z';
    const T1 = '2026-06-01T09:00:00.000Z';
    const T2 = '2026-06-01T10:00:00.000Z';
    const runBase = { slot: 'bs-w1', harness: 'fake', cwd: '/x', heartbeat_at: T0 };

    test('shift is the open shift with its members; shifts lists newest first with their orders', async () => {
      const id = await f.issue({ title: 'a', state: 'todo' });
      await syncAll();
      const order1 = insertOrder(f.db, { kind: 'issue', ref: id }, new Date(T0));
      setOrderState(f.db, order1.id, 'done', T1);
      const order2 = insertOrder(f.db, { kind: 'issue', ref: id }, new Date(T2));
      insertShift(f.db, 'u1', T0);
      endShift(f.db, 'u1', T1);
      insertShift(f.db, 'u2', T2);
      insertShiftIssue(f.db, 'u2', id, T2);

      const state = await read();

      expect(state?.shift).toEqual({ id: 'u2', started_at: T2, issues: [{ id, seen_at: T2 }] });
      expect(state?.shifts).toEqual([
        { id: 'u2', started_at: T2, issues: 1, orders: [order2.id] },
        { id: 'u1', started_at: T0, ended_at: T1, issues: 0, orders: [order1.id] },
      ]);
    });

    test('without an open shift, shift is the latest ended one', async () => {
      insertShift(f.db, 'u1', T0);
      endShift(f.db, 'u1', T1);
      insertShift(f.db, 'u2', T1);
      endShift(f.db, 'u2', T2);

      const state = await read();

      expect(state?.shift).toEqual({ id: 'u2', started_at: T1, ended_at: T2, issues: [] });
    });

    test('runs, rounds and issue_workflows keep covering a settled member after its order is done', async () => {
      const id = await f.issue({ title: 'a', state: 'done' });
      await syncAll();
      const order = insertOrder(f.db, { kind: 'issue', ref: id }, new Date(T0));
      setOrderState(f.db, order.id, 'done', T1);
      insertShift(f.db, 'u1', T0);
      insertShiftIssue(f.db, 'u1', id, T0);
      setShiftIssueSettled(f.db, 'u1', id, T1);
      const run = insertRun(f.db, {
        ...runBase,
        issue_id: id,
        phase: 'build',
        handle: 'h1',
        status: 'done',
        started_at: T0,
      });
      insertFailure(f.db, { issue_id: id, round: 1, kind: 'conflict', fingerprint: 'fp' });

      const state = await read();

      expect(state?.scope).toEqual([]);
      expect(state?.shift?.issues).toEqual([{ id, seen_at: T0, settled_at: T1 }]);
      expect(state?.runs.map((r) => r.id)).toEqual([run.id]);
      expect(state?.rounds).toEqual([expect.objectContaining({ issue: id, round: 1 })]);
      expect(Object.keys(state?.issue_workflows ?? {})).toEqual([id]);
    });

    test('input.shift returns that shift with its runs; an unknown id is not_found', async () => {
      const a = await f.issue({ title: 'a', state: 'done' });
      const b = await f.issue({ title: 'b', state: 'done' });
      await syncAll();
      insertShift(f.db, 'u1', T0);
      endShift(f.db, 'u1', T1);
      insertShiftIssue(f.db, 'u1', a, T0);
      insertShift(f.db, 'u2', T2);
      insertShiftIssue(f.db, 'u2', b, T2);
      const old = insertRun(f.db, {
        ...runBase,
        issue_id: a,
        phase: 'build',
        handle: 'h1',
        status: 'done',
        started_at: T0,
      });
      insertRun(f.db, {
        ...runBase,
        issue_id: b,
        phase: 'build',
        handle: 'h2',
        status: 'done',
        started_at: T2,
      });

      const state = await readLoopState({
        homes: f.b.homes,
        backlog,
        ctx: owner,
        lock,
        shift: 'u1',
      });

      expect(state?.shift?.id).toBe('u1');
      expect(state?.runs.map((r) => r.id)).toEqual([old.id]);
      expect(state?.shifts.map((s) => s.id)).toEqual(['u2', 'u1']);
      await expect(
        readLoopState({ homes: f.b.homes, backlog, ctx: owner, lock, shift: 'nope' }),
      ).rejects.toMatchObject({ code: 'not_found' });
    });

    test('a member that no longer exists in the backlog stays in shift.issues', async () => {
      insertShift(f.db, 'u1', T0);
      insertShiftIssue(f.db, 'u1', 'gone', T0);
      insertRun(f.db, {
        ...runBase,
        issue_id: 'gone',
        phase: 'build',
        handle: 'h1',
        status: 'done',
        started_at: T0,
      });

      const state = await read();

      expect(state?.shift?.issues).toEqual([{ id: 'gone', seen_at: T0 }]);
      expect(state?.issue_workflows).toEqual({});
      expect(state?.runs).toHaveLength(1);
    });

    test('an unknown shift id on a state.db of version 2 is not_found', async () => {
      f.db.close();
      for (const suffix of ['', '-wal', '-shm'])
        await rm(f.paths.stateDb + suffix, { force: true });
      const old = new DatabaseSync(f.paths.stateDb);
      old.exec(MIGRATIONS[0] as string);
      old.exec(MIGRATIONS[1] as string);
      old.exec("INSERT INTO kv (key, value) VALUES ('schema_version', '2')");
      old.close();

      await expect(
        readLoopState({ homes: f.b.homes, backlog, ctx: owner, lock, shift: 'nope' }),
      ).rejects.toMatchObject({ code: 'not_found' });
    });

    test('shifts[].orders lists only orders that overlap the shift, boundaries included', async () => {
      const id = await f.issue({ title: 'a', state: 'todo' });
      await syncAll();
      const T3 = '2026-06-01T11:00:00.000Z';
      const T4 = '2026-06-01T12:00:00.000Z';
      const make = (from: string, to?: string) => {
        const o = insertOrder(f.db, { kind: 'issue', ref: id }, new Date(from));
        if (to !== undefined) setOrderState(f.db, o.id, 'done', to);
        return o.id;
      };
      const before = make(T0, T1);
      const endsAtStart = make(T0, T2);
      const startsAtEnd = make(T3, T4);
      const after = make(T4);
      const open = make(T1);
      insertShift(f.db, 'u1', T2);
      endShift(f.db, 'u1', T3);

      const state = await read();

      expect(state?.shifts[0]?.orders).toEqual([endsAtStart, startsAtEnd, open]);
      expect(state?.shifts[0]?.orders).not.toContain(before);
      expect(state?.shifts[0]?.orders).not.toContain(after);
    });

    test('shifts lists only the 50 newest; an older one stays reachable by its id and is then listed too', async () => {
      const at = (n: number) => new Date(Date.parse(T0) + n * 60_000).toISOString();
      for (let n = 0; n < 52; n++) {
        insertShift(f.db, `s${n}`, at(n));
        endShift(f.db, `s${n}`, at(n));
      }

      const latest = await read();
      expect(latest?.shifts).toHaveLength(50);
      expect(latest?.shifts[0]?.id).toBe('s51');
      expect(latest?.shifts.at(-1)?.id).toBe('s2');

      const old = await readLoopState({ homes: f.b.homes, backlog, ctx: owner, lock, shift: 's0' });
      expect(old?.shift?.id).toBe('s0');
      expect(old?.shifts.map((s) => s.id)).toEqual([
        ...(latest?.shifts.map((s) => s.id) ?? []),
        's0',
      ]);
    });

    test('a state.db on version 2 yields shifts: [] and no shift', async () => {
      f.db.close();
      for (const suffix of ['', '-wal', '-shm'])
        await rm(f.paths.stateDb + suffix, { force: true });
      const old = new DatabaseSync(f.paths.stateDb);
      old.exec(MIGRATIONS[0] as string);
      old.exec(MIGRATIONS[1] as string);
      old.exec("INSERT INTO kv (key, value) VALUES ('schema_version', '2')");
      old.close();

      const state = await read();

      expect(state?.shifts).toEqual([]);
      expect(state).not.toHaveProperty('shift');
    });
  });

  describe('merges', () => {
    const T0 = '2026-06-01T08:00:00.000Z';

    test('merges lists every merge job of scope and shift members, ended ones too', async () => {
      const scoped = await f.issue({ title: 's', state: 'todo' });
      const member = await f.issue({ title: 'm', state: 'done' });
      await syncAll();
      f.order('issue', scoped);
      insertShift(f.db, 'u1', T0);
      insertShiftIssue(f.db, 'u1', member, T0);
      const open = insertMergeJob(f.db, {
        issue_id: scoped,
        repo: 'app',
        target: 'main',
        branch: 'b',
      });
      const done = insertMergeJob(f.db, {
        issue_id: member,
        repo: 'app',
        target: 'main',
        branch: 'b',
      });
      updateMergeJob(
        f.db,
        done.id,
        { status: 'merged', new_sha: 'abc', started_at: T0 },
        new Date(T0),
      );

      const state = await read();

      expect(state?.merges).toEqual([
        {
          id: open.id,
          issue: scoped,
          kind: 'issue',
          repo: 'app',
          target: 'main',
          status: 'pending',
          created_at: open.created_at,
          updated_at: open.updated_at,
        },
        {
          id: done.id,
          issue: member,
          kind: 'issue',
          repo: 'app',
          target: 'main',
          status: 'merged',
          started_at: T0,
          new_sha: 'abc',
          created_at: done.created_at,
          updated_at: T0,
        },
      ]);
    });

    test('a job of an issue outside both is left out', async () => {
      const scoped = await f.issue({ title: 's', state: 'todo' });
      const other = await f.issue({ title: 'o', state: 'done' });
      await syncAll();
      f.order('issue', scoped);
      const kept = insertMergeJob(f.db, {
        issue_id: scoped,
        repo: 'app',
        target: 'main',
        branch: 'b',
      });
      insertMergeJob(f.db, { issue_id: other, repo: 'app', target: 'main', branch: 'b' });

      const state = await read();

      expect(state?.merges.map((j) => j.id)).toEqual([kept.id]);
    });
  });

  test('a stuck order feeds the scope', async () => {
    const id = await f.issue({ title: 'x', state: 'todo' });
    setOrderState(f.db, f.order('issue', id), 'stuck');
    await syncAll();

    expect((await read())?.scope).toEqual([id]);
  });

  test('a queue the Backstube paused itself carries the reason', async () => {
    const id = await f.issue({ title: 'w', state: 'in_progress', assignee: 'bs-w1' });
    await syncAll();
    insertMergeJob(f.db, { issue_id: id, repo: 'app', target: 'main', branch: 'b' });
    const reason = { kind: 'verify_base', target: 'main', sha: 'b0b0b0b0', log: '/logs/x.log' };
    kvSet(f.db, 'paused', JSON.stringify({ all: false, repos: ['app'] }));
    kvSet(f.db, 'paused_reason:app', JSON.stringify(reason));

    const state = await read();

    expect(state?.queues).toMatchObject([{ repo: 'app', paused: true, paused_reason: reason }]);
  });

  test('paused.all marks every queue paused', async () => {
    const id = await f.issue({ title: 'x', state: 'todo' });
    await syncAll();
    insertMergeJob(f.db, { issue_id: id, repo: 'app', target: 'main', branch: 'b' });
    kvSet(f.db, 'paused', JSON.stringify({ all: true, repos: [] }));

    const state = await read();

    expect(state?.paused).toEqual({ all: true, repos: [] });
    expect(state?.queues[0]?.paused).toBe(true);
  });

  test('a pause by the brake on harness failures carries its reason in paused (backstube.md §2.6.5)', async () => {
    await f.issue({ title: 'x', state: 'todo' });
    await syncAll();
    const harness = { harness: 'claude', runs: ['r-1', 'r-2', 'r-3'] };
    kvSet(f.db, 'paused', JSON.stringify({ all: true, repos: [] }));
    kvSet(f.db, 'paused_harness', JSON.stringify(harness));

    expect((await read())?.paused).toEqual({ all: true, repos: [], harness });
  });

  test('a blocked_by target missing from the backlog raises nothing', async () => {
    const gone = await f.issue({ title: 'gone', state: 'todo' });
    const id = await f.issue({ title: 'w', state: 'todo', assignee: 'bs-w1' });
    await moveIssue(owner, id, { to: 'blocked', blockedBy: [gone] });
    await syncAll();
    await rm(join(requireRoot(owner), 'issues', gone.slice(3, 5), gone), {
      recursive: true,
      force: true,
    });

    expect((await read())?.attention).toEqual([]);
  });

  test('last_merge breaks an updated_at tie by the larger job id', async () => {
    const id = await f.issue({ title: 'x', state: 'todo' });
    await syncAll();
    const at = new Date('2026-06-01T10:00:00Z');
    for (const sha of ['first', 'second']) {
      const j = insertMergeJob(f.db, { issue_id: id, repo: 'app', target: 'main', branch: 'b' });
      updateMergeJob(f.db, j.id, { status: 'merged', new_sha: sha }, at);
    }

    expect((await read())?.queues[0]?.last_merge?.new_sha).toBe('second');
  });

  test('last_merge skips a merged job without a commit', async () => {
    const id = await f.issue({ title: 'x', state: 'todo' });
    await syncAll();
    const job = (at: string, sha: string | null) => {
      const j = insertMergeJob(f.db, { issue_id: id, repo: 'app', target: 'main', branch: 'b' });
      updateMergeJob(f.db, j.id, { status: 'merged', new_sha: sha }, new Date(at));
    };
    job('2026-06-01T10:00:00Z', 'real');
    job('2026-06-01T11:00:00Z', null);

    expect((await read())?.queues[0]?.last_merge).toMatchObject({ issue: id, new_sha: 'real' });
  });

  test('a running tick and a reader report the same last_tick and instance', async () => {
    const clock = Date.parse('2026-06-01T10:00:00.000Z');
    await syncNow(owner, noSpawn);
    const engine = await startEngine({
      homes: f.b.homes,
      env: f.b.env,
      backlog,
      runtimes: { acp: f.runtime },
      now: () => new Date(clock),
      lock,
      sync: noSpawn,
    });
    try {
      await engine.tick();

      const state = await read();

      expect(state?.instance).toEqual({
        running: true,
        host: expect.any(String),
        pid: process.pid,
        last_tick: '2026-06-01T10:00:00.000Z',
      });
    } finally {
      await engine.stop();
    }
  });
});

describe('readQueues', () => {
  const seed = () => {
    const job = (repo: string, target: string) =>
      insertMergeJob(f.db, { issue_id: 'bck-x', repo, target, branch: 'b' });
    return { app: job('app', 'main'), lib: job('lib', 'dev') };
  };

  test('without state.db there are no queues', async () => {
    await rm(join(f.b.homes.backeHome, 'loop'), { recursive: true, force: true });
    expect(await readQueues({ homes: f.b.homes, backlog })).toEqual([]);
  });

  test('is the queues of the read model, filtered by repo', async () => {
    const { lib } = seed();
    kvSet(f.db, 'paused', JSON.stringify({ all: false, repos: ['lib'] }));
    const all = await readQueues({ homes: f.b.homes, backlog });
    expect(all).toEqual((await read())?.queues);
    expect(all.map((q) => q.repo)).toEqual(['app', 'lib']);
    expect(await readQueues({ homes: f.b.homes, backlog, repo: 'lib' })).toEqual([
      {
        repo: 'lib',
        target: 'dev',
        paused: true,
        pending: [{ id: lib.id, issue: 'bck-x', kind: 'issue' }],
      },
    ]);
    expect(await readQueues({ homes: f.b.homes, backlog, repo: 'none' })).toEqual([]);
  });
});

describe('readLoopState with a given snapshot', () => {
  test('yields the same JSON as without and never loads the backlog itself', async () => {
    await createSprint(owner, { slug: 's1' });
    await createProject(owner, { path: 'p1' });
    const parent = await f.issue({ title: 'parent', state: 'todo' });
    await createIssue(owner, { title: 'child', parent, state: 'todo' });
    const sp = await f.issue({ title: 'sprint', state: 'todo', sprints: ['s1'] });
    await f.issue({ title: 'project', state: 'todo', projects: ['p1'] });
    await moveIssue(owner, sp, { to: 'done' });
    await f.issue({ title: 'mine', state: 'review', assignee: 'bs-review' });
    f.order('issue', parent);
    f.order('sprint', 's1');
    f.order('project', 'p1');
    await syncAll();
    const without = await read();
    const snapshot = await loadSnapshot(requireRoot(owner));
    vi.mocked(openSnapshot).mockClear();

    const given = await readLoopState({ homes: f.b.homes, backlog, ctx: owner, lock, snapshot });

    expect(given).toEqual(without);
    expect(given?.orders.map((o) => o.issues.length)).toEqual([2, 1, 1]);
    expect(vi.mocked(openSnapshot)).not.toHaveBeenCalled();
  });

  test('reads the backlog from the given snapshot, not from the working copy', async () => {
    const id = await f.issue({ title: 'w', state: 'todo', assignee: 'bs-w1' });
    await syncAll();
    const before = await loadSnapshot(requireRoot(owner));
    await moveIssue(owner, id, { to: 'on_hold' });

    const state = await readLoopState({
      homes: f.b.homes,
      backlog,
      ctx: owner,
      lock,
      snapshot: before,
    });

    expect(state?.attention).toEqual([]);
    expect((await read())?.attention).toEqual([{ issue: id, kind: 'on_hold', reason: 'On hold' }]);
  });
});

describe('workflows and limits', () => {
  test('lists the phases of built-in and configured workflows and the round limits', async () => {
    const raw = JSON.parse(await readFile(f.paths.config, 'utf8'));
    await writeFile(
      f.paths.config,
      JSON.stringify({
        ...raw,
        limits: { review_rounds: 5 },
        workflows: {
          custom: {
            repo: 'none',
            cwd: 'scratch',
            phases: [{ name: 'draft' }, { name: 'polish' }],
          },
        },
      }),
    );

    const state = await read();

    expect(state?.workflows).toEqual({
      superpowers: BUILTIN_WORKFLOWS.superpowers.phases.map((p) => p.name),
      direct: BUILTIN_WORKFLOWS.direct.phases.map((p) => p.name),
      task: BUILTIN_WORKFLOWS.task.phases.map((p) => p.name),
      custom: ['draft', 'polish'],
    });
    expect(state?.limits).toEqual({ review_rounds: 5, integrate_rounds: 3 });
  });

  test('integrate_targets names the phase integrate leads to in each workflow with merge', async () => {
    const raw = JSON.parse(await readFile(f.paths.config, 'utf8'));
    await writeFile(
      f.paths.config,
      JSON.stringify({
        ...raw,
        workflows: {
          plain: {
            repo: 'required',
            cwd: 'worktree',
            phases: [{ name: 'build' }, { name: 'merge', role: 'backstube' }],
          },
          draft: { repo: 'none', cwd: 'scratch', phases: [{ name: 'draft' }] },
        },
      }),
    );

    const state = await read();

    // Ohne Reviewer vor `merge` führt `integrate` direkt zu `merge`; ohne `merge` gibt es kein Ziel.
    expect(state?.integrate_targets).toEqual({
      superpowers: 'review',
      direct: 'review',
      plain: 'merge',
    });
  });

  test('integrate_returns names the phase integrate returns to after a conflict at the fresh base', async () => {
    const id = await f.issue({ title: 'w', state: 'in_progress', assignee: 'bs-w1' });
    const outside = await f.issue({ title: 'outside', state: 'todo' });
    await syncAll();
    kvSet(f.db, `integrate_return:${id}`, 'build');
    kvSet(f.db, `integrate_return:${outside}`, 'build');

    const state = await read();

    expect(state?.integrate_returns).toEqual({ [id]: 'build' });
  });

  test('issue_workflows resolves like the engine: issue, proposal, order, host config', async () => {
    const raw = JSON.parse(await readFile(f.paths.config, 'utf8'));
    await writeFile(
      f.paths.config,
      JSON.stringify({
        ...raw,
        workflows: { custom: { repo: 'none', cwd: 'scratch', phases: [{ name: 'draft' }] } },
      }),
    );
    const held = { assignee: 'bs-w1', state: 'in_progress' };
    const ordered = await f.issue({ title: 'ordered', state: 'todo' });
    const own = await f.issue({ title: 'own', ...held, props: ['backstube.workflow=task'] });
    const plain = await f.issue({ title: 'plain', ...held });
    // Ein unbekannter Name hält das Issue an: Er fehlt.
    const proposal = await f.issue({ title: 'p', ...held, props: ['backstube.proposal=x.md'] });
    const unknown = await f.issue({ title: 'u', ...held, props: ['backstube.workflow=nope'] });
    // Zwei Aufträge: Es gilt der mit der kleinsten ID, wie in der Engine.
    insertOrder(f.db, { kind: 'issue', ref: ordered, workflow: 'custom' });
    insertOrder(f.db, { kind: 'issue', ref: ordered, workflow: 'task' });
    await syncAll();

    const state = await read();

    expect(state?.scope).toEqual([ordered, own, plain, proposal, unknown].sort());
    expect(state?.issue_workflows).toEqual({
      [ordered]: 'custom',
      [own]: 'task',
      [plain]: 'direct',
      [proposal]: 'superpowers',
    });
  });

  test('names issue and kind of waiting merge jobs in id order', async () => {
    const a = await f.issue({ title: 'a', state: 'todo' });
    const b = await f.issue({ title: 'b', state: 'todo' });
    const first = insertMergeJob(f.db, { issue_id: a, repo: 'app', target: 'main', branch: 'a' });
    const second = insertMergeJob(f.db, {
      issue_id: b,
      repo: 'app',
      target: 'main',
      branch: 'b',
      kind: 'docs',
    });

    const state = await read();

    expect(state?.queues[0]?.pending).toEqual([
      { id: first.id, issue: a, kind: 'issue' },
      { id: second.id, issue: b, kind: 'docs' },
    ]);
  });
});

describe('readLoopInstance', () => {
  test('is undefined without config and idle without state.db', async () => {
    expect(readLoopInstance({ homes: f.b.homes, backlog: 'elsewhere' })).toBe(undefined);
    await rm(f.paths.stateDb);
    expect(readLoopInstance({ homes: f.b.homes, backlog, lock })).toEqual({
      running: false,
      host: null,
      pid: null,
      last_tick: null,
    });
  });

  test('carries last_tick', () => {
    kvSet(f.db, 'last_tick', 'T7');
    expect(readLoopInstance({ homes: f.b.homes, backlog, lock })?.last_tick).toBe('T7');
  });
});

describe('readJournalSince', () => {
  test('is empty without state.db', () => {
    expect(readJournalSince({ homes: f.b.homes, backlog: 'elsewhere', after: 0 })).toEqual([]);
  });

  test('returns only newer entries, oldest first, up to limit', () => {
    for (let i = 0; i < 4; i++) {
      f.db
        .prepare(
          "INSERT INTO step_events (tick, issue_id, action, rule, status, created_at) VALUES (1, 'x', 'a', '2.1', 'succeeded', '2026-06-01T10:00:00.000Z')",
        )
        .run();
    }
    expect(readJournalSince({ homes: f.b.homes, backlog, after: 1 }).map((e) => e.id)).toEqual([
      2, 3, 4,
    ]);
    expect(
      readJournalSince({ homes: f.b.homes, backlog, after: 1, limit: 2 }).map((e) => e.id),
    ).toEqual([2, 3]);
  });
});

describe('readJournalPage', () => {
  test('is empty without state.db', () => {
    expect(readJournalPage({ homes: f.b.homes, backlog: 'elsewhere' })).toEqual({ events: [] });
  });

  test('pages newest first with next_before and filters by issue', async () => {
    const insert = (issue: string | null) =>
      f.db
        .prepare(
          "INSERT INTO step_events (tick, issue_id, action, rule, status, created_at) VALUES (1, ?, 'a', '2.1', 'succeeded', '2026-06-01T10:00:00.000Z')",
        )
        .run(issue);
    insert('x');
    insert('y');
    insert('x');

    const first = readJournalPage({ homes: f.b.homes, backlog, limit: 2 });
    expect(first.events.map((e) => e.id)).toEqual([3, 2]);
    expect(first.next_before).toBe(2);
    expect(first.events[0]).toHaveProperty('issue', 'x');

    const second = readJournalPage({
      homes: f.b.homes,
      backlog,
      limit: 2,
      before: first.next_before,
    });
    expect(second).toEqual({ events: [expect.objectContaining({ id: 1 })] });

    const filtered = readJournalPage({ homes: f.b.homes, backlog, issue: 'x' });
    expect(filtered.events.map((e) => e.id)).toEqual([3, 1]);
  });

  test('maps rows to issue, run and a parsed payload with snake_case keys', () => {
    const payload = {
      rule: '3.1',
      kind: 'start_phase',
      resetAttempts: true,
      plan: { workflowSource: 'issue', phase: { name: 'run' } },
      runs: [{ heartbeatAt: 'x' }],
      env: { BACKE_USER: 'bs-w1' },
    };
    f.db
      .prepare(
        "INSERT INTO step_events (tick, issue_id, run_id, action, rule, status, payload_json, created_at) VALUES (4, 'x', NULL, 'start_phase', '3.1', 'started', ?, '2026-06-01T10:00:00.000Z')",
      )
      .run(JSON.stringify(payload));
    f.db
      .prepare(
        "INSERT INTO step_events (tick, issue_id, action, rule, status, created_at) VALUES (4, NULL, 'claim', '3.2', 'skipped', '2026-06-01T10:00:01.000Z')",
      )
      .run();

    expect(readJournalPage({ homes: f.b.homes, backlog }).events).toEqual([
      {
        id: 2,
        tick: 4,
        issue: null,
        run: null,
        action: 'claim',
        rule: '3.2',
        status: 'skipped',
        payload: null,
        created_at: '2026-06-01T10:00:01.000Z',
      },
      {
        id: 1,
        tick: 4,
        issue: 'x',
        run: null,
        action: 'start_phase',
        rule: '3.1',
        status: 'started',
        payload: {
          rule: '3.1',
          kind: 'start_phase',
          reset_attempts: true,
          plan: { workflow_source: 'issue', phase: { name: 'run' } },
          runs: [{ heartbeat_at: 'x' }],
          env: { BACKE_USER: 'bs-w1' },
        },
        created_at: '2026-06-01T10:00:00.000Z',
      },
    ]);
  });
});
