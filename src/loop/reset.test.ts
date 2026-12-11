import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { catchErrAsync } from '../../test/helpers/catch.ts';
import { type LoopFixture, loopFixture, mergeFixture } from '../../test/helpers/loop.ts';
import type { Issue } from '../core/schemas.ts';
import { createIssue, type IssueCreateInput, moveIssue } from '../services/issues.ts';
import { openSnapshot } from '../services/read.ts';
import { createSprint } from '../services/sprints.ts';
import { executeWrite } from '../services/write.ts';
import { BACKLOG_CONFIG } from '../store/layout.ts';
import {
  insertFailure,
  insertMergeJob,
  insertRun,
  insertShift,
  kvGet,
  kvKeys,
  kvSet,
  listFailures,
  listMergeJobs,
  listOrders,
  listRuns,
  openShift,
  type RunStatus,
  updateMergeJob,
  updateRun,
} from './db/tables.ts';
import { acquireInstance } from './instance.ts';
import { readJournal } from './journal.ts';
import { type ResetInput, runReset } from './reset.ts';

let f: LoopFixture;

const NOW = '2026-12-10T12:00:00.000Z';

const reset = async (over: Partial<ResetInput> = {}) =>
  runReset({
    ctx: await f.b.context(),
    homes: f.b.homes,
    env: f.b.env,
    as: f.as,
    yes: true,
    now: () => new Date(NOW),
    ...over,
  });

const read = async (id: string): Promise<Issue> =>
  (await openSnapshot(await f.b.context())).snapshot.issues.get(id)?.data as Issue;

/** Ein Run des Issues im Status `status`; `running` trägt den Handle `h-<id>`. */
function run(issue: string, status: RunStatus, phase = 'build', slot = 'bs-w1'): string {
  const row = insertRun(f.db, {
    issue_id: issue,
    phase,
    slot,
    harness: 'fake',
    cwd: '/x',
    handle: 'h',
    status: 'running',
    started_at: '2026-12-06T09:00:00.000Z',
    heartbeat_at: '2026-12-06T09:00:00.000Z',
  });
  if (status !== 'running') {
    updateRun(f.db, row.id, { status, ended_at: '2026-12-06T09:05:00.000Z' });
  }
  return row.id;
}

const job = (issue: string, kind: 'issue' | 'revert' = 'issue') =>
  insertMergeJob(f.db, { issue_id: issue, kind, repo: 'webapp', target: 'default', branch: 'b' })
    .id;

/** Ein Issue, wie es der letzte Loop hinterließ: am Slot, `integrate` gescheitert. */
const stuck = (over: Partial<IssueCreateInput> = {}) =>
  f.issue({
    title: 'Stuck',
    state: 'in_progress',
    assignee: 'bs-w1',
    props: [
      'backstube.phase=integrate',
      'backstube.status=failed',
      'backstube.session=bs-x-integrate-1',
      'backstube.attempts=1',
      'backstube.round=2',
      'backstube.workflow=direct',
      'backstube.predecided=3',
    ],
    ...over,
  });

const NONE = { runs: 0, jobs: 0 };

const OPTIONS = [
  { key: 'continue', title: 'Weiter', consequence: 'Es geht weiter.' },
  { key: 'hold', title: 'Anhalten', consequence: 'Das Issue ruht.' },
];

const journal = () => readJournal(f.db, { limit: 100 }).events.reverse();

beforeEach(async () => {
  f = await loopFixture({ slots: ['bs-w1', 'bs-w2'], remote: false });
});

describe('runReset --reset', () => {
  test('gibt ein gehaltenes Issue zurück: todo, ohne Rolle und Laufzustand; was der Mensch einstellte, bleibt', async () => {
    const id = await stuck();

    const out = await reset({ ref: id });

    const issue = await read(id);
    expect(issue.state).toBe('todo');
    expect(issue.assignee).toBeUndefined();
    expect(issue.props).toEqual({ 'backstube.workflow': 'direct', 'backstube.predecided': '3' });
    expect(out).toEqual({
      applied: true,
      orders: [],
      issues: [
        {
          id,
          from: 'in_progress',
          to: 'todo',
          assignee: 'bs-w1',
          cancelled: [],
          residue: { runs: 0, jobs: 0, failures: 0 },
        },
      ],
    });
  });

  test('räumt state.db des Issues ab: offene Runs killed, failures, offene Merge-Jobs und kv fallen weg; Beendetes bleibt', async () => {
    const id = await stuck();
    const other = await stuck({ title: 'Other' });
    const done = run(id, 'done');
    const waiting = run(id, 'waiting');
    const parked = run(id, 'parked');
    const running = run(id, 'running');
    const foreign = run(other, 'running', 'build', 'bs-w2');
    const failedJob = job(id);
    updateMergeJob(f.db, failedJob, { status: 'verify_failed' });
    const openJob = job(id);
    const foreignJob = job(other);
    const failure = insertFailure(f.db, {
      issue_id: id,
      round: 1,
      kind: 'verify_failed',
      fingerprint: 'sha256:a',
      merge_job_id: failedJob,
    });
    insertFailure(f.db, { issue_id: other, round: 1, kind: 'conflict', fingerprint: 'sha256:b' });
    for (const key of [
      `integrate_head:${id}`,
      `integrate_return:${id}`,
      `split_gate:${id}`,
      `proposal_declined:${id}`,
      `resume_vetoes:${id}`,
      `fresh_base_errors:${id}`,
      `ask_seen:${id}`,
      `ask_call:${running}`,
      `asked_ms:${parked}`,
      `job_errors:${openJob}`,
      `failure_escalated:${failure.id}`,
      `integrate_errors:${failure.id}`,
      `ask_seen:${other}`,
      `job_errors:${foreignJob}`,
    ]) {
      kvSet(f.db, key, '1');
    }

    const out = await reset({ ref: id });

    expect(out.issues[0]?.residue).toEqual({ runs: 3, jobs: 1, failures: 1 });
    const status = new Map(listRuns(f.db).map((r) => [r.id, r]));
    expect(status.get(done)?.status).toBe('done');
    for (const r of [waiting, parked, running]) expect(status.get(r)?.status).toBe('killed');
    expect(status.get(running)?.ended_at).toBe(NOW);
    expect(status.get(waiting)?.ended_at).toBe('2026-12-06T09:05:00.000Z');
    expect(status.get(foreign)?.status).toBe('running');
    expect(listMergeJobs(f.db).map((j) => j.id)).toEqual([failedJob, foreignJob]);
    expect(listFailures(f.db, id)).toEqual([]);
    expect(listFailures(f.db, other)).toHaveLength(1);
    const left = kvKeys(f.db, '').filter((k) => /^[a-z_]+:/.test(k) && !k.startsWith('instance'));
    expect(left.sort()).toEqual([`ask_seen:${other}`, `job_errors:${foreignJob}`].sort());
  });

  test('hält den Reset im Journal fest: Regel doctor, State davor, Assignee, abgebrochene Entscheidungen', async () => {
    const id = await stuck();

    await reset({ ref: id });

    expect(journal().filter((e) => e.rule === 'doctor')).toMatchObject([
      { action: 'reset', status: 'succeeded', issue_id: id, created_at: NOW },
    ]);
    expect(JSON.parse(journal().at(-1)?.payload_json as string)).toEqual({
      from: 'in_progress',
      to: 'todo',
      assignee: 'bs-w1',
      cancelled: [],
    });
  });

  test('bricht offene Entscheidungen einer Rolle in blocked_by ab und lässt Blocker des Menschen stehen', async () => {
    const id = await stuck();
    const escalation = await createIssue(await f.as('backstube'), {
      title: 'Issue kommt nicht weiter',
      type: 'decision',
      decision: { options: OPTIONS },
      assignee: f.b.handle,
    });
    const question = await createIssue(await f.as('bs-w1'), {
      title: 'Welche Ablage?',
      type: 'decision',
      decision: { options: OPTIONS },
      assignee: f.b.handle,
      props: [`backstube.asked_by=${id}`],
    });
    const human = await f.issue({ title: 'Erst das hier' });
    // Die Rückfrage im Live-Fenster blockiert noch nicht: Sie hängt nur über `asked_by` am Issue.
    const blockers = [escalation.id as string, human];
    await moveIssue(await f.as('backstube'), id, { to: 'blocked', blockedBy: blockers });

    const out = await reset({ ref: id });

    const issue = await read(id);
    expect(issue.state).toBe('todo');
    expect(issue.blocked_by).toBeUndefined();
    expect((await read(escalation.id as string)).state).toBe('cancelled');
    expect((await read(question.id as string)).state).toBe('cancelled');
    expect((await read(human)).state).toBe('backlog');
    expect(out.issues).toMatchObject([
      { id, from: 'blocked', cancelled: [escalation.id, question.id].sort() },
    ]);
  });

  test('on_hold geht auf todo', async () => {
    const id = await stuck();
    await moveIssue(await f.b.context(), id, { to: 'on_hold' });

    await reset({ ref: id });

    expect((await read(id)).state).toBe('todo');
  });

  test('ein Issue-Ziel umfasst seine Sub-Issues; Issues ohne Spuren und Entscheidungen bleiben, wie sie sind', async () => {
    const parent = await f.issue({
      title: 'Parent',
      state: 'in_progress',
      assignee: 'backstube',
      props: ['backstube.phase=close'],
    });
    const part = await stuck({ title: 'Part', parent });
    const untouched = await f.issue({ title: 'Untouched', parent, state: 'in_progress' });
    const outside = await stuck({ title: 'Outside' });

    const out = await reset({ ref: parent });

    expect(out.issues.map((i) => i.id).sort()).toEqual([parent, part].sort());
    expect((await read(parent)).assignee).toBeUndefined();
    expect((await read(untouched)).state).toBe('in_progress');
    expect((await read(outside)).assignee).toBe('bs-w1');
  });

  test('ein Sprint-Ziel setzt nur dessen Issues zurück; erledigte bleiben', async () => {
    await createSprint(await f.b.context(), { slug: 's1' });
    const inside = await stuck({ sprints: ['s1'] });
    const settled = await stuck({ title: 'Done', sprints: ['s1'] });
    await moveIssue(await f.b.context(), settled, { to: 'cancelled' });
    const outside = await stuck({ title: 'Outside' });

    const out = await reset({ ref: 's1' });

    expect(out.issues.map((i) => i.id)).toEqual([inside]);
    expect((await read(settled)).assignee).toBe('bs-w1');
    expect((await read(outside)).assignee).toBe('bs-w1');
  });

  test('Reste nur in state.db: ein zweiter Aufruf räumt sie ab, ein dritter findet nichts', async () => {
    const id = await f.issue({ title: 'Clean in backlog', state: 'todo' });
    const running = run(id, 'running');
    job(id);

    const second = await reset({ ref: id });

    expect(second).toMatchObject({
      applied: true,
      issues: [
        { id, from: 'todo', to: 'todo', cancelled: [], residue: { runs: 1, jobs: 1, failures: 0 } },
      ],
    });
    expect(second.issues[0]).not.toHaveProperty('assignee');
    expect(listRuns(f.db).find((r) => r.id === running)?.status).toBe('killed');
    expect(listMergeJobs(f.db)).toEqual([]);

    let asked = false;
    const third = await reset({
      ref: id,
      yes: false,
      confirm: async () => {
        asked = true;
        return true;
      },
    });
    expect(third).toEqual({ applied: false, orders: [], issues: [] });
    expect(asked).toBe(false);
  });

  test('im strikten Modus geht review Schritt für Schritt auf todo, auch aus der Pause', async () => {
    const owner = await f.b.context();
    const config = await readFile(join(f.b.root, BACKLOG_CONFIG), 'utf8');
    await executeWrite(owner, {
      kind: 'manual',
      subject: 'strict',
      changes: [
        {
          path: BACKLOG_CONFIG,
          content: config.replace(/\n}\n$/, ',\n  "workflow": { "strict": true }\n}\n'),
        },
      ],
    });
    const review = await stuck({ state: 'review' });
    const held = await stuck({ title: 'Held', state: 'review' });
    await moveIssue(owner, held, { to: 'on_hold' });

    await reset({ ref: review });
    await reset({ ref: held });

    expect((await read(review)).state).toBe('todo');
    expect((await read(held)).state).toBe('todo');
  });

  test('fragt mit der Vorschau nach; ein Nein schreibt nichts', async () => {
    const id = await stuck();
    run(id, 'running');
    let seen: unknown;

    const out = await reset({
      ref: id,
      yes: false,
      confirm: async (plan) => {
        seen = plan;
        return false;
      },
    });

    expect(out.applied).toBe(false);
    expect(seen).toEqual({ orders: out.orders, issues: out.issues, discard: false, loose: NONE });
    expect(out.issues).toMatchObject([{ id, from: 'in_progress', residue: { runs: 1 } }]);
    expect((await read(id)).assignee).toBe('bs-w1');
    expect(listRuns(f.db, { status: ['running'] })).toHaveLength(1);
    expect(journal()).toEqual([]);
  });

  test('ohne --yes und ohne Terminal: usage, bevor etwas geschrieben wird', async () => {
    const id = await stuck();

    const err = await catchErrAsync(() => reset({ ref: id, yes: false }));

    expect(err.code).toBe('usage');
    expect(err.hint).toContain('--yes');
    expect((await read(id)).assignee).toBe('bs-w1');
  });

  test('lebt eine Instanz, ist es conflict, und nichts ändert sich', async () => {
    const id = await stuck();
    acquireInstance(f.db, { host: 'h1', pid: 4711, started_at: NOW }, alive);

    const err = await catchErrAsync(() => reset({ ref: id, lock: alive }));

    expect(err.code).toBe('conflict');
    expect(err.hint).toContain('backe loop stop');
    expect((await read(id)).assignee).toBe('bs-w1');
    expect(JSON.parse(kvGet(f.db, 'instance') as string).pid).toBe(4711);
  });

  test('gibt die Instanz danach wieder frei', async () => {
    const id = await stuck();

    await reset({ ref: id });

    expect(kvGet(f.db, 'instance')).toBeUndefined();
  });

  test('ein unbekanntes Ziel ist not_found', async () => {
    expect((await catchErrAsync(() => reset({ ref: 'nope' }))).code).toBe('not_found');
  });

  test('ein Ziel, das auf Sprint und Issue passt, ist ambiguous; die volle Issue-ID meint das Issue', async () => {
    const id = await stuck();
    const short = id.slice(id.indexOf('-') + 1, id.indexOf('-') + 5);
    await createSprint(await f.b.context(), { slug: short });

    const err = await catchErrAsync(() => reset({ ref: short }));

    expect(err.code).toBe('ambiguous');
    expect(err.hint).toContain('--clear');
    expect((await reset({ ref: id })).issues.map((i) => i.id)).toEqual([id]);
  });

  test('weder Ziel noch --clear, oder beides: usage', async () => {
    expect((await catchErrAsync(() => reset())).code).toBe('usage');
    expect((await catchErrAsync(() => reset({ ref: 'x', clear: true }))).code).toBe('usage');
  });
});

const alive = { host: 'h1', isAlive: () => true, bootTime: 0 };

describe('runReset --clear', () => {
  test('zieht alle Aufträge zurück, setzt jedes Issue mit Spuren zurück und schließt, was sonst offen ist', async () => {
    await createSprint(await f.b.context(), { slug: 's1' });
    const a = await stuck({ sprints: ['s1'] });
    const b = await stuck({ title: 'No order' });
    const clean = await f.issue({ title: 'Clean' });
    const live = f.order('sprint', 's1');
    const stuckOrder = f.order('issue', b);
    f.db.prepare("UPDATE orders SET state = 'stuck' WHERE id = ?").run(stuckOrder);
    const ended = f.order('issue', a);
    f.db.prepare("UPDATE orders SET state = 'done', ended_at = ? WHERE id = ?").run(NOW, ended);
    kvSet(f.db, `stuck_seen:${stuckOrder}`, '[]');
    const question = await f.issue({ title: 'Frage', assignee: 'bs-triage' });
    const triage = run(question, 'running', 'triage', 'bs-triage');
    const done = await f.issue({ title: 'Merged', state: 'done' });
    const revert = job(done, 'revert');
    insertShift(f.db, 'shift-1', '2026-12-06T08:00:00.000Z');

    const out = await reset({ clear: true });

    expect(out.orders).toEqual([live, stuckOrder]);
    expect(out.issues.map((i) => i.id).sort()).toEqual([a, b, question].sort());
    expect(listOrders(f.db).map((o) => [o.id, o.state, o.ended_at])).toEqual([
      [live, 'stopped', NOW],
      [stuckOrder, 'stopped', NOW],
      [ended, 'done', NOW],
    ]);
    expect(kvGet(f.db, `stuck_seen:${stuckOrder}`)).toBeUndefined();
    expect((await read(a)).state).toBe('todo');
    expect((await read(b)).state).toBe('todo');
    expect((await read(clean)).state).toBe('backlog');
    expect(listRuns(f.db).find((r) => r.id === triage)?.status).toBe('killed');
    expect(listMergeJobs(f.db).find((j) => j.id === revert)).toBeUndefined();
    expect(openShift(f.db)).toBeUndefined();
  });

  test('nur Aufträge, keine Issues: fragt nach und zieht sie zurück', async () => {
    const order = f.order('issue', await f.issue({ title: 'Open' }));
    let seen: unknown;

    const out = await reset({
      clear: true,
      yes: false,
      confirm: async (plan) => {
        seen = plan;
        return true;
      },
    });

    expect(seen).toEqual({ orders: [order], issues: [], discard: false, loose: NONE });
    expect(out).toEqual({ applied: true, orders: [order], issues: [] });
    expect(listOrders(f.db)[0]?.state).toBe('stopped');
  });

  test('nur lose Reste: die Vorschau zählt sie, und der Lauf schließt sie', async () => {
    const done = await f.issue({ title: 'Merged', state: 'done' });
    run(done, 'running');
    job(done, 'revert');
    let seen: unknown;

    const out = await reset({
      clear: true,
      yes: false,
      confirm: async (plan) => {
        seen = plan;
        return true;
      },
    });

    expect(seen).toMatchObject({ orders: [], issues: [], loose: { runs: 1, jobs: 1 } });
    expect(out.applied).toBe(true);
    expect(listRuns(f.db, { status: ['running'] })).toEqual([]);
    expect(listMergeJobs(f.db)).toEqual([]);
  });

  test('nichts da: schreibt nichts und fragt nicht', async () => {
    await f.issue({ title: 'Clean' });

    expect(await reset({ clear: true, yes: false, confirm: async () => true })).toEqual({
      applied: false,
      orders: [],
      issues: [],
    });
  });
});

describe('runReset --discard gegen ein echtes Repo', () => {
  test('ohne --discard bleiben Worktree und Branch stehen', async () => {
    const m = await mergeFixture({ assignee: 'bs-w1', state: 'in_progress', phase: 'integrate' });
    f = m;

    const out = await reset({ ref: m.id });

    expect(out.issues[0]).not.toHaveProperty('branches');
    expect(existsSync(m.worktree)).toBe(true);
    expect(await m.git(m.clone, 'branch', '--list', `backstube/${m.id}`)).not.toBe('');
  });

  test('mit --discard fallen Worktree und Branch weg; Ergebnis und Journal nennen Repo, Branch und Commit', async () => {
    const m = await mergeFixture({ assignee: 'bs-w1', state: 'in_progress', phase: 'integrate' });
    f = m;
    const sha = await m.git(m.clone, 'rev-parse', `backstube/${m.id}`);
    const branches = [{ repo: 'webapp', branch: `backstube/${m.id}`, sha }];

    const out = await reset({ ref: m.id, discard: true });

    expect(out.issues[0]?.branches).toEqual(branches);
    expect(existsSync(m.worktree)).toBe(false);
    expect(await m.git(m.clone, 'branch', '--list', `backstube/${m.id}`)).toBe('');
    // Der Commit steht im Journal, sobald der Branch weg ist: vor dem Batch im Backlog, damit er
    // auch dann nachzulesen ist, wenn der Reset danach scheitert.
    expect(journal().map((e) => [e.action, JSON.parse(e.payload_json as string).branches])).toEqual(
      [
        ['discard', branches],
        ['reset', undefined],
      ],
    );
  });

  test('die Vorschau nennt --discard', async () => {
    const id = await stuck();
    let seen: { discard?: boolean } = {};

    await reset({
      ref: id,
      discard: true,
      yes: false,
      confirm: async (plan) => {
        seen = plan;
        return false;
      },
    });

    expect(seen.discard).toBe(true);
  });
});

test('ohne Config der Backstube: not_found mit Hinweis auf init', async () => {
  const { rm } = await import('node:fs/promises');
  await rm(f.paths.config);

  const err = await catchErrAsync(() => reset({ clear: true }));

  expect(err.code).toBe('not_found');
  expect(err.hint).toContain('backe loop init');
});
