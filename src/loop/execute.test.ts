import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  addCodeRepo,
  type LoopFixture,
  loopFixture,
  type MergeFixture,
  mergeFixture,
} from '../../test/helpers/loop.ts';
import { askless } from '../../test/helpers/loop-runtime.ts';
import { updateUserConfig } from '../context/user-config.ts';
import { BackeError } from '../core/errors.ts';
import type { Issue } from '../core/schemas.ts';
import { git } from '../git/exec.ts';
import { addAttachment, getAttachment } from '../services/attachments.ts';
import { claimIssue } from '../services/claim.ts';
import { listIssueComments } from '../services/comments.ts';
import { decideIssue, editIssue, moveIssue, reopenIssue, resumeIssue } from '../services/issues.ts';
import { createProject } from '../services/projects.ts';
import { openSnapshot } from '../services/read.ts';
import { createSprint } from '../services/sprints.ts';
import { syncNow } from '../services/sync.ts';
import { executeWrite } from '../services/write.ts';
import { BACKLOG_CONFIG } from '../store/layout.ts';
import type { Action } from './actions.ts';
import { intakeQuestions } from './ask-intake.ts';
import {
  approvalOptions,
  closeComment,
  closePartStoppedText,
  docsChangesText,
  docsWithoutPartsText,
  escalationHeldText,
  escalationOptions,
  splitApprovalOptions,
} from './backlog-texts.ts';
import { LoopConfigSchema } from './config.ts';
import {
  insertFailure,
  insertMergeJob,
  insertOrder,
  insertRun,
  kvDelete,
  kvGet,
  kvSet,
  listFailures,
  listMergeJobs,
  listOrders,
  listRuns,
  type RunRow,
  setOrderState,
  updateMergeJob,
  updateRun,
} from './db/tables.ts';
import { type EngineDeps, executeAction } from './execute.ts';
import { readHarnessPause } from './harness-brake.ts';
import { readJournal } from './journal.ts';
import { conflictFingerprint } from './merge/fingerprint.ts';
import { runMergeJob } from './merge/runner.ts';
import type { Notice } from './notify.ts';
import type { OrderReport } from './order-end.ts';
import { withdrawOrder } from './orders.ts';
import { planTick } from './plan.ts';
import { DEFAULT_ALLOW } from './runtime/allow.ts';
import type { HarnessRuntime, SpawnSpec } from './runtime/types.ts';
import { buildSnapshot, readPaused } from './snapshot.ts';
import { BUILTIN_WORKFLOWS, backstubeView, resolveStart } from './workflows.ts';

const noSpawn = { sleep: async () => {}, spawn: () => {} };

const T1 = '2026-06-01T10:00:00.000Z';
const INSTANCE_1 = '2026-06-01T09:00:00.000Z';
const INSTANCE_2 = '2026-06-01T11:00:00.000Z';
const T2 = '2026-06-01T11:00:05.000Z';

const TASK = 'backstube.workflow=task';

let f: LoopFixture;

beforeEach(async () => {
  f = await loopFixture({ slots: ['bs-w1'], script: () => ({ kind: 'hang' }) });
});

afterEach(async () => {
  await f.runtime.settle();
  expect(f.runtime.errors).toEqual([]);
});

function deps(over: Partial<EngineDeps> = {}): EngineDeps {
  return f.deps({ now: () => new Date(T1), instanceStartedAt: INSTANCE_1, ...over });
}

/** Ein Tick ohne Ausführung: Sync von `backstube`, Snapshot, Planer. */
async function plan(d: EngineDeps): Promise<Action[]> {
  await syncNow(await f.as('backstube'), noSpawn);
  const s = await buildSnapshot(d, d.tick);
  return planTick(s, { now: d.now(), cfg: d.cfg, workflows: d.workflows });
}

async function runAll(actions: Action[], d: EngineDeps): Promise<void> {
  for (const a of actions) await executeAction(a, d);
}

const forIssue = (actions: Action[], id: string) =>
  actions.filter((a) => 'issue' in a && a.issue === id);

/** Das Issue, wie es die Arbeitskopie der Rolle sieht. */
async function seen(role: string, id: string): Promise<Issue> {
  const { snapshot } = await openSnapshot(await f.as(role));
  return snapshot.issues.get(id)?.data as Issue;
}

const journal = () => readJournal(f.db, { limit: 100 }).events.reverse();
const statuses = (action: string) =>
  journal()
    .filter((e) => e.action === action)
    .map((e) => e.status);

/** Ein Issue, das `bs-w1` hält, ohne andere Angabe im Workflow `task` (Arbeitsverzeichnis `scratch`). */
async function heldIssue(props: string[] = []): Promise<string> {
  const workflow = props.some((p) => p.startsWith('backstube.workflow=')) ? [] : [TASK];
  const id = await f.issue({
    title: 'held',
    assignee: 'bs-w1',
    state: 'in_progress',
    props: [...workflow, ...props],
  });
  await syncNow(await f.b.context(), noSpawn);
  return id;
}

function runRow(issue: string, over: Partial<Omit<RunRow, 'id' | 'ended_at'>> = {}): RunRow {
  return insertRun(f.db, {
    issue_id: issue,
    phase: 'run',
    slot: 'bs-w1',
    harness: 'fake',
    cwd: '/x',
    handle: null,
    status: 'running',
    started_at: T1,
    heartbeat_at: T1,
    ...over,
  });
}

const runOf = (id: string) => listRuns(f.db).find((r) => r.id === id);

describe('start_phase', () => {
  test('a working directory that throws (e.g. a failing fetch) inserts no run and books nothing', async () => {
    const id = await heldIssue();
    const d = deps({
      workdirs: {
        prepare: async () => {
          throw new BackeError('unexpected', 'git fetch failed');
        },
        cleanup: async () => [],
        traces: async () => ({ dirs: new Set(), branches: new Set() }),
      },
    });
    const actions = await plan(d);

    await runAll(actions, d);

    expect(listRuns(f.db)).toEqual([]);
    expect(statuses('start_phase')).toEqual(['started', 'failed']);
    expect(backstubeView(await seen('backstube', id))).toMatchObject({ attempts: 0 });
    expect(backstubeView(await seen('backstube', id)).status).toBeUndefined();
    expect(f.runtime.spawned).toEqual([]);
  });

  /** Workdirs, deren `prepare` nach `script` wirft (`true`) oder an die echten weitergibt. */
  /**
   * Workdirs, deren `prepare` nach `script` wirft (`true`) oder an die echten weitergibt; die Uhr
   * steht auf `clock.now`.
   */
  function flaky(script: boolean[], clock = { now: Date.parse(T1) }): EngineDeps {
    const real = deps().workdirs;
    return deps({
      now: () => new Date(clock.now),
      workdirs: {
        ...real,
        prepare: async (input) => {
          if (script.shift() === true) throw new BackeError('unexpected', 'git fetch failed');
          return real.prepare(input);
        },
      },
    });
  }

  test('a transient prepare failure followed by success holds nothing and resets the count', async () => {
    const id = await heldIssue();
    const d = flaky([true, false]);
    await runAll(await plan(d), d);
    expect(JSON.parse(kvGet(f.db, `prepare_failures:${id}:run`) as string)).toEqual({
      count: 1,
      first: T1,
      last: T1,
    });
    await runAll(await plan(d), d);

    expect(statuses('start_phase')).toEqual(['started', 'failed', 'started', 'succeeded']);
    expect((await seen('backstube', id)).state).toBe('in_progress');
    expect(listRuns(f.db)).toHaveLength(1);
    expect(kvGet(f.db, `prepare_failures:${id}:run`)).toBeUndefined();
  });

  test('failures within one burst of immediate ticks hold nothing, however many', async () => {
    const id = await heldIssue();
    const clock = { now: Date.parse(T1) };
    const d = flaky([true, true, true], clock);
    for (let i = 0; i < 3; i++) {
      await runAll(await plan(d), d);
      clock.now += 50;
    }
    expect((await seen('backstube', id)).state).toBe('in_progress');
    expect(statuses('start_phase').filter((x) => x === 'failed')).toHaveLength(3);
    expect(JSON.parse(kvGet(f.db, `prepare_failures:${id}:run`) as string)).toEqual({
      count: 3,
      first: T1,
      last: new Date(Date.parse(T1) + 100).toISOString(),
    });
  });

  test('limits.attempts failures spanning 10 × tick_s put the issue on hold with the last error', async () => {
    const id = await heldIssue();
    const clock = { now: Date.parse(T1) };
    const d = flaky([true, true], clock);
    await runAll(await plan(d), d);
    // Genau die Untergrenze von 10 × tick_s (60 s) später.
    clock.now += 600_000;
    await runAll(await plan(d), d);

    expect(statuses('start_phase')).toEqual(['started', 'failed', 'started', 'succeeded']);
    expect(listRuns(f.db)).toEqual([]);
    expect((await seen('backstube', id)).state).toBe('on_hold');
    const comments = await listIssueComments(await f.as('backstube'), id);
    expect(comments.at(-1)?.body.trim()).toBe(
      'Preparing the working directory failed 2 times in a row; last error: git fetch failed',
    );
    expect(kvGet(f.db, `prepare_failures:${id}:run`)).toBeUndefined();
  });

  test('a long gap between two failures starts a new streak instead of holding', async () => {
    const id = await heldIssue();
    const clock = { now: Date.parse(T1) };
    const d = flaky([true, true], clock);
    await runAll(await plan(d), d);
    // Rechner zu, Backstube gestoppt: Der nächste Fehler kommt Stunden später.
    clock.now += 5 * 3_600_000;
    await runAll(await plan(d), d);
    expect((await seen('backstube', id)).state).toBe('in_progress');
    const later = new Date(clock.now).toISOString();
    expect(JSON.parse(kvGet(f.db, `prepare_failures:${id}:run`) as string)).toEqual({
      count: 1,
      first: later,
      last: later,
    });
  });

  test('an unreadable streak counts as none', async () => {
    const id = await heldIssue();
    for (const junk of ['{', JSON.stringify({ count: 5 })]) {
      kvSet(f.db, `prepare_failures:${id}:run`, junk);
      const d = flaky([true]);
      await runAll(await plan(d), d);
      expect(JSON.parse(kvGet(f.db, `prepare_failures:${id}:run`) as string)).toMatchObject({
        count: 1,
      });
    }
    expect((await seen('backstube', id)).state).toBe('in_progress');
  });

  test('just under the floor the second failure still holds nothing', async () => {
    const id = await heldIssue();
    const clock = { now: Date.parse(T1) };
    const d = flaky([true, true], clock);
    await runAll(await plan(d), d);
    clock.now += 599_999;
    await runAll(await plan(d), d);
    expect((await seen('backstube', id)).state).toBe('in_progress');
  });

  test.each([
    ['Ziel.\n', true],
    ['', false],
  ])(
    'under a sprint order a sprint with goal %j is named in the prompt: %s (backstube.md §2.8)',
    async (body, named) => {
      await createSprint(await f.b.context(), { slug: 's1', body });
      const id = await f.issue({
        title: 'held',
        assignee: 'bs-w1',
        state: 'in_progress',
        sprints: ['s1'],
        props: [TASK],
      });
      f.order('sprint', 's1');
      await syncNow(await f.b.context(), noSpawn);
      const d = deps();
      await runAll(await plan(d), d);
      const prompt = f.runtime.spawned.find((s) => s.issue === id)?.prompt ?? '';
      expect(prompt).toContain(', triage `bs-triage`');
      expect(prompt.includes(', triage `bs-triage`, sprint `s1`.')).toBe(named);
      expect(prompt.includes('sprint')).toBe(named);
    },
  );

  test('the model of the phase reaches the spawn', async () => {
    const id = await heldIssue();
    const base = deps();
    const task = BUILTIN_WORKFLOWS.task;
    const d = deps({
      cfg: {
        ...base.cfg,
        workflows: { task: { ...task, phases: task.phases.map((p) => ({ ...p, model: 'opus' })) } },
      },
    });
    await runAll(await plan(d), d);
    expect(f.runtime.spawned).toMatchObject([{ issue: id, model: 'opus' }]);
  });

  test('creates the run, writes the props and spawns in scratch as the slot', async () => {
    const id = await heldIssue();
    const d = deps();
    const actions = await plan(d);
    expect(forIssue(actions, id)).toMatchObject([
      { rule: '3.1', kind: 'start_phase', slot: 'bs-w1', resetAttempts: true, bumpRound: false },
    ]);

    await runAll(actions, d);

    const [run] = listRuns(f.db);
    expect(run).toMatchObject({
      issue_id: id,
      phase: 'run',
      slot: 'bs-w1',
      harness: 'fake',
      handle: 'fake-1',
      status: 'running',
      started_at: T1,
    });
    const spec = f.runtime.spawned[0];
    expect(spec?.cwd.startsWith(f.paths.scratch)).toBe(true);
    expect(spec?.env.BACKE_USER).toBe('bs-w1');
    // Eine Phase darf Rückfragen stellen (`rueckfragen.md §2.2`).
    expect(spec).toMatchObject({
      run: run?.id,
      issue: id,
      phase: 'run',
      harness: 'fake',
      elicitation: true,
    });
    expect(spec?.prompt).toContain(`Issue \`${id}\``);
    // Die Übergänge kommen aus dem Workflow (`backstube.md §2.8`).
    // Ohne Repo läuft `task` im Scratch-Verzeichnis, und der Prompt sagt das.
    expect(spec?.prompt).toMatch(
      /mode `scratch`, phase `run`, next phase \S+, state after \S+, human \S+, triage `bs-triage`\./,
    );
    const props = (await seen('backstube', id)).props;
    expect(props).toMatchObject({
      'backstube.status': 'running',
      'backstube.session': run?.id,
      'backstube.attempts': 0,
    });
    // Den Harness hält die Run-Zeile fest; `backstube.harness` setzt nur der Mensch (backstube.md §2.4).
    expect(props).not.toHaveProperty(['backstube.harness']);
    const started = journal().filter((e) => e.action === 'start_phase');
    expect(started.map((e) => [e.status, e.run_id])).toEqual([
      ['started', null],
      ['succeeded', null],
    ]);
    expect(JSON.parse(started[1]?.payload_json ?? '')).toEqual({ run: run?.id, handle: 'fake-1' });
  });

  test('the start props are in the working copy of the slot before the spawn, so the session reads its own run', async () => {
    const id = await heldIssue();
    const d = deps();
    let atSpawn: Issue | undefined;
    const runtime: HarnessRuntime = {
      ...askless,
      spawn: async (spec) => {
        // Ohne eigenen Sync: `backe mcp` der Session holt unter `sync.mode: manual` nichts.
        atSpawn = await seen(spec.slot, spec.issue);
        return f.runtime.spawn(spec);
      },
      alive: (handle) => f.runtime.alive(handle),
      kill: (handle) => f.runtime.kill(handle),
      link: (handle) => f.runtime.link(handle),
      list: () => f.runtime.list(),
      onExit: (listener) => f.runtime.onExit(listener),
    };

    await runAll(await plan(d), deps({ runtimes: { acp: runtime } }));

    const [run] = listRuns(f.db);
    expect(run?.issue_id).toBe(id);
    expect(atSpawn?.props).toMatchObject({
      'backstube.status': 'running',
      'backstube.session': run?.id,
    });
  });

  test('bumpRound raises backstube.round, resetAttempts false keeps attempts', async () => {
    const id = await heldIssue(['backstube.attempts:=1', 'backstube.round:=1']);
    const d = deps();
    const issue = await seen('backstube', id);
    const plan = {
      workflow: 'task',
      workflowSource: 'issue' as const,
      phase: {
        name: 'run',
        role: 'slot' as const,
        skills: [],
        proposal_skills: [],
        fresh_base: false,
      },
      harness: 'fake',
      skills: [],
      choices: [],
    };
    expect(backstubeView(issue).round).toBe(1);

    await executeAction(
      {
        rule: '3.1',
        kind: 'start_phase',
        issue: id,
        slot: 'bs-w1',
        plan,
        resetAttempts: false,
        bumpRound: true,
      },
      d,
    );

    expect((await seen('backstube', id)).props).toMatchObject({
      'backstube.attempts': 1,
      'backstube.round': 2,
    });
  });

  test('an obstacle of the working directory puts the issue on hold instead', async () => {
    const id = await heldIssue(['backstube.workflow=direct', 'backstube.repo=webapp']);
    const d = deps();
    const actions = await plan(d);
    expect(forIssue(actions, id)).toMatchObject([{ kind: 'start_phase' }]);

    await runAll(actions, d);

    expect(f.runtime.spawned).toEqual([]);
    expect(listRuns(f.db)).toEqual([]);
    expect((await seen('backstube', id)).state).toBe('on_hold');
    const comments = await listIssueComments(await f.as('backstube'), id);
    // Der Grund steht am Wechsel nach on_hold, wie bei einem Menschen, der zurückstellt.
    expect(comments.at(-1)).toMatchObject({ to: 'on_hold' });
    expect(comments.at(-1)?.body).toContain("Project repo 'webapp' has no local path");
  });

  describe('proposal reference (backstube.md §2.5.7)', () => {
    const PROPOSAL = 'docs/proposals/sessions.md';

    /** Ein von `bs-w1` gehaltenes Issue mit Proposal-Bezug auf ein Proposal mit dem Status `status`. */
    async function proposalIssue(status: string): Promise<string> {
      await addCodeRepo(f, 'webapp', {
        files: { [PROPOSAL]: `# Sessions\n\n> **Status: ${status}.** Kopf.\n\n## 1 Ziel\n` },
      });
      const id = await f.issue({
        title: 'proposal',
        assignee: 'bs-w1',
        state: 'in_progress',
        repos: ['webapp'],
        props: [`backstube.proposal=${PROPOSAL}`],
      });
      await syncNow(await f.b.context(), noSpawn);
      return id;
    }

    /** Die Freigabe, auf die das Issue wartet: sein einziger Blocker. */
    async function approvalFor(id: string): Promise<Issue> {
      const work = await seen('backstube', id);
      expect(work.state).toBe('blocked');
      expect(work.blocked_by).toHaveLength(1);
      return seen('backstube', work.blocked_by?.[0] as string);
    }

    /** Der Mensch antwortet mit `to`, dann ein Tick, der fortsetzt und startet. */
    async function answer(
      decision: string,
      to: 'done' | 'cancelled',
      d: EngineDeps,
    ): Promise<void> {
      const human = await f.b.context();
      if (to === 'done') await decideIssue(human, decision, { choice: ['approve'] });
      else await moveIssue(human, decision, { to });
      await syncNow(await f.b.context(), noSpawn);
      await runAll(await plan(d), d);
      await runAll(await plan(d), d);
    }

    /** Ein Klon des Repos als Arbeitsverzeichnis des Issues, wie es `prepare` anlegt. */
    async function worktreeOf(clone: string): Promise<EngineDeps['workdirs']> {
      const cwd = join(f.b.homes.home, 'wt');
      await git(['clone', '-q', clone, cwd], { cwd: f.b.homes.home });
      return {
        prepare: async () => ({ cwd, addDirs: [], repo: 'webapp' }),
        cleanup: async () => [],
        traces: async () => ({ dirs: new Set(), branches: new Set() }),
      };
    }

    test('a draft proposal asks the human for approval as a decision and blocks the issue on it', async () => {
      const id = await proposalIssue('Entwurf');
      const d = deps();

      await runAll(await plan(d), d);

      expect(listRuns(f.db)).toEqual([]);
      expect(f.runtime.spawned).toEqual([]);
      const approval = await approvalFor(id);
      expect(approval).toMatchObject({
        title: `Approve proposal ${PROPOSAL}?`,
        assignee: f.cfg.human,
        creator: 'backstube',
        repos: ['webapp'],
        type: 'decision',
        decision: { options: approvalOptions(id), recommended: 'approve' },
        props: { 'backstube.proposal': PROPOSAL },
      });
      // Freigaben nehmen nur ihre Optionen (rueckfragen.md §2.11.4).
      expect(approval.decision).not.toHaveProperty('own');
      expect(approval.props).toEqual({ 'backstube.proposal': PROPOSAL });
      const comments = await listIssueComments(await f.as('backstube'), id);
      expect(comments.at(-1)?.body).toContain(approval.id);
    });

    test('a second issue on the same draft waits for the open approval instead of asking again', async () => {
      const first = await proposalIssue('Entwurf');
      const d = deps();
      await runAll(await plan(d), d);
      const approval = await approvalFor(first);
      const second = await f.issue({
        title: 'proposal 2',
        assignee: 'bs-w1',
        state: 'in_progress',
        repos: ['webapp'],
        props: [`backstube.proposal=${PROPOSAL}`],
      });
      await syncNow(await f.b.context(), noSpawn);

      await runAll(await plan(d), d);

      expect((await approvalFor(second)).id).toBe(approval.id);
    });

    test('after the approval the first start sets the Status line to spezifiziert in the branch, as backstube', async () => {
      const id = await proposalIssue('Entwurf');
      const clone = join(f.b.homes.home, 'code', 'webapp');
      const d = deps({ workdirs: await worktreeOf(clone) });
      await runAll(await plan(d), d);
      const approval = await approvalFor(id);

      await answer(approval.id, 'done', d);

      expect(f.runtime.spawned).toHaveLength(1);
      const cwd = join(f.b.homes.home, 'wt');
      expect(await readFile(join(cwd, PROPOSAL), 'utf8')).toContain(
        '> **Status: spezifiziert.** Kopf.',
      );
      const head = await git(['log', '-1', '--format=%ae%n%s'], { cwd });
      expect(head.stdout.trim().split('\n')).toEqual([
        'backstube@backe.invalid',
        `${PROPOSAL}: spezifiziert (approved in ${approval.id})`,
      ]);
    });

    test('a commit hook rejecting the status commit starts nothing and leaves no changed line; at limits.attempts the issue holds', async () => {
      const id = await proposalIssue('Entwurf');
      const clone = join(f.b.homes.home, 'code', 'webapp');
      const d = deps({ workdirs: await worktreeOf(clone) });
      const cwd = join(f.b.homes.home, 'wt');
      const hook = join(cwd, '.git', 'hooks', 'commit-msg');
      await writeFile(hook, '#!/bin/sh\necho "subject is not conventional" >&2\nexit 1\n');
      await chmod(hook, 0o755);
      await runAll(await plan(d), d);
      const approval = await approvalFor(id);

      await answer(approval.id, 'done', d);
      await runAll(await plan(d), d);

      expect(f.runtime.spawned).toEqual([]);
      expect(await readFile(join(cwd, PROPOSAL), 'utf8')).toContain('> **Status: Entwurf.**');
      expect((await git(['status', '--porcelain'], { cwd })).stdout).toBe('');
      expect((await seen('backstube', id)).state).toBe('on_hold');
      const comments = await listIssueComments(await f.as('backstube'), id);
      expect(comments.map((c) => c.body)).toContainEqual(
        expect.stringContaining(`Committing the approved status of ${PROPOSAL} failed 2 times`),
      );
    });

    test('a declined approval holds the issue; resumed, it asks again', async () => {
      const id = await proposalIssue('Entwurf');
      const d = deps();
      await runAll(await plan(d), d);
      const declined = await approvalFor(id);

      await answer(declined.id, 'cancelled', d);

      expect(f.runtime.spawned).toEqual([]);
      expect((await seen('backstube', id)).state).toBe('on_hold');
      // Kommentare derselben Sekunde und desselben Autors ordnet der Zufallsteil des Dateinamens.
      const comments = await listIssueComments(await f.as('backstube'), id);
      expect(comments.map((c) => c.body)).toContainEqual(
        expect.stringContaining(`was not approved (${declined.id})`),
      );

      await resumeIssue(await f.b.context(), id);
      await syncNow(await f.b.context(), noSpawn);
      await runAll(await plan(d), d);

      const again = await approvalFor(id);
      expect(again.id).not.toBe(declined.id);
    });

    test('a later phase does not check the proposal again', async () => {
      const id = await proposalIssue('Entwurf');
      runRow(id, { phase: 'spec', status: 'failed' });
      const d = deps({
        workdirs: {
          prepare: async () => ({ cwd: '/x', addDirs: [], repo: 'webapp' }),
          cleanup: async () => [],
          traces: async () => ({ dirs: new Set(), branches: new Set() }),
        },
      });

      await runAll(await plan(d), d);

      expect((await seen('backstube', id)).state).toBe('in_progress');
      expect(f.runtime.spawned).toHaveLength(1);
    });

    test('a specified proposal starts', async () => {
      const id = await proposalIssue('spezifiziert');
      const d = deps({
        workdirs: {
          prepare: async () => ({ cwd: '/x', addDirs: [], repo: 'webapp' }),
          cleanup: async () => [],
          traces: async () => ({ dirs: new Set(), branches: new Set() }),
        },
      });
      await runAll(await plan(d), d);
      expect((await seen('backstube', id)).state).toBe('in_progress');
      expect(f.runtime.spawned).toHaveLength(1);
    });

    test('a repo without a local path is left to the working directory hold', async () => {
      await addCodeRepo(f, 'webapp', { local: false });
      const id = await f.issue({
        title: 'proposal',
        assignee: 'bs-w1',
        state: 'in_progress',
        repos: ['webapp'],
        props: [`backstube.proposal=${PROPOSAL}`],
      });
      await syncNow(await f.b.context(), noSpawn);
      const d = deps();

      await runAll(await plan(d), d);

      expect((await seen('backstube', id)).state).toBe('on_hold');
      const comments = await listIssueComments(await f.as('backstube'), id);
      expect(comments.at(-1)?.body).toContain("Project repo 'webapp' has no local path");
    });
  });

  test('a failing spawn closes the run as failed and books the crash', async () => {
    const id = await heldIssue();
    const broken: HarnessRuntime = {
      ...askless,
      spawn: async () => {
        throw new Error('no such binary');
      },
      alive: async () => false,
      kill: async () => {},
      link: () => undefined,
      list: async () => [],
      onExit: () => () => {},
    };
    const d = deps({ runtimes: { acp: broken } });

    await runAll(await plan(d), d);

    const [run] = listRuns(f.db);
    expect(run).toMatchObject({ status: 'failed', handle: null, ended_at: T1 });
    expect((await seen('backstube', id)).props).toMatchObject({
      'backstube.status': 'failed',
      'backstube.attempts': 1,
    });
    expect(statuses('start_phase')).toEqual(['started', 'failed']);
    // Zählt für die Bremse bei systemischen Harness-Fehlern (backstube.md §2.6.5).
    expect(JSON.parse(kvGet(f.db, `harness_dry:${run?.harness}`) ?? '[]')).toEqual([run?.id]);
  });

  describe('session setup', () => {
    /** Config mit `harnesses.fake` aus `fake` und dem Repo `webapp` mit `verify`. */
    function cfgWith(fake: Record<string, unknown>) {
      return LoopConfigSchema.parse({
        human: f.cfg.human,
        harness: 'fake',
        slots: ['bs-w1'],
        harnesses: { fake: { runtime: 'acp', command: ['fake'], ...fake } },
        repos: { webapp: { verify: ['pnpm test'] } },
      });
    }

    /** Ein Arbeitsverzeichnis mit `.mcp.json` und ein `prepare`, das es mit `webapp` liefert. */
    async function workdir(mcpJson: string) {
      const cwd = join(f.b.homes.home, 'wt');
      await mkdir(cwd, { recursive: true });
      await writeFile(join(cwd, '.mcp.json'), mcpJson);
      return {
        cwd,
        workdirs: {
          prepare: async () => ({ cwd, addDirs: ['/extra'], repo: 'webapp' }),
          cleanup: async () => [],
          traces: async () => ({ dirs: new Set<string>(), branches: new Set<string>() }),
        },
      };
    }

    const PROJECT = JSON.stringify({ mcpServers: { db: { command: '/opt/db' } } });

    test('the extra directories bring their MCP servers and, via the env, their CLAUDE.md', async () => {
      await heldIssue();
      const { cwd, workdirs } = await workdir(PROJECT);
      const extra = join(f.b.homes.home, 'extra');
      await mkdir(extra, { recursive: true });
      await writeFile(
        join(extra, '.mcp.json'),
        JSON.stringify({ mcpServers: { tool: { command: '/opt/tool' } } }),
      );
      const prepare = async () => ({ cwd, addDirs: [extra], repo: 'webapp' });
      const d = deps({ cfg: cfgWith({}), workdirs: { ...workdirs, prepare } });

      await runAll(await plan(d), d);

      const spec = f.runtime.spawned[0];
      expect(spec?.mcpServers.map((s) => s.name)).toEqual(['backe', 'tool']);
      expect(spec?.env.CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD).toBe('1');
    });

    test('env, backe mcp as the slot, the allow of the harness and the addDirs of prepare', async () => {
      await heldIssue();
      const { cwd, workdirs } = await workdir(PROJECT);
      const d = deps({ cfg: cfgWith({ allow: ['read', 'execute:make *'] }), workdirs });

      await runAll(await plan(d), d);

      const spec = f.runtime.spawned[0];
      expect(spec?.cwd).toBe(cwd);
      expect(spec?.addDirs).toEqual(['/extra']);
      // Mit Haupt-Repo läuft `task` im Clone: Modus `repo` (`backstube.md §2.5.3`).
      expect(spec?.prompt).toContain('workflow `task`, mode `repo`, phase `run`');
      expect(spec?.mode).toBe('repo');
      expect(spec?.allow).toEqual(['read', 'execute:make *']);
      expect(spec?.env).toMatchObject({ BACKE_USER: 'bs-w1', BACKE_LOOP_PORT_BASE: '41000' });
      // Ohne `project_mcp` nur `backe mcp`; die Test-Env setzt `BACKE_HOME`.
      expect(spec?.mcpServers).toEqual([
        {
          name: 'backe',
          command: [...d.backe.command, 'mcp', '--backlog', d.backe.backlog],
          env: { BACKE_USER: 'bs-w1', BACKE_HOME: f.b.homes.backeHome },
        },
      ]);
    });

    test('without allow everything but the blocklist; project servers with project_mcp', async () => {
      await heldIssue();
      const { workdirs } = await workdir(PROJECT);
      const d = deps({ cfg: cfgWith({ project_mcp: true }), workdirs });

      await runAll(await plan(d), d);

      const spec = f.runtime.spawned[0];
      expect(spec?.allow).toEqual(DEFAULT_ALLOW);
      expect(spec?.mcpServers.map((s) => [s.name, s.command])).toEqual([
        ['backe', [...d.backe.command, 'mcp', '--backlog', d.backe.backlog]],
        ['db', ['/opt/db']],
      ]);
    });

    test('a broken .mcp.json fails the start like a failing spawn', async () => {
      const id = await heldIssue();
      const { workdirs } = await workdir('{ broken');
      const d = deps({ cfg: cfgWith({ project_mcp: true }), workdirs });

      await runAll(await plan(d), d);

      expect(f.runtime.spawned).toEqual([]);
      expect(listRuns(f.db)[0]).toMatchObject({ status: 'failed', handle: null });
      expect((await seen('backstube', id)).props).toMatchObject({
        'backstube.status': 'failed',
        'backstube.attempts': 1,
      });
      expect(statuses('start_phase')).toEqual(['started', 'failed']);
    });
  });

  test('a crash after insertRun and before spawn restarts after an engine restart, attempts unchanged', async () => {
    const id = await heldIssue();
    const first = deps({
      hooks: {
        crashPoint: (a, point) => {
          if (a.kind === 'start_phase' && point === 'props_written') throw new Error('crash');
        },
      },
    });
    const [start] = forIssue(await plan(first), id);
    await expect(executeAction(start as Action, first)).rejects.toThrow('crash');
    const [orphan] = listRuns(f.db);
    expect(orphan).toMatchObject({ status: 'running', handle: null });
    expect(f.runtime.spawned).toEqual([]);

    const second = deps({ instanceStartedAt: INSTANCE_2, now: () => new Date(T2), tick: 2 });
    const actions = await plan(second);
    expect(forIssue(actions, id)).toMatchObject([
      { rule: '2.8', kind: 'restart', run: orphan?.id, slot: 'bs-w1' },
    ]);
    await runAll(actions, second);

    expect(runOf(orphan?.id as string)).toMatchObject({ status: 'killed', ended_at: T2 });
    const runs = listRuns(f.db);
    expect(runs.at(-1)).toMatchObject({
      status: 'running',
      handle: 'fake-1',
      harness: 'fake',
      started_at: T2,
    });
    expect((await seen('backstube', id)).props).toMatchObject({
      'backstube.attempts': 0,
      'backstube.session': runs.at(-1)?.id,
    });
    expect(f.runtime.spawned).toHaveLength(1);
  });
});

describe('crash before the backlog write', () => {
  test('an orphan run without handle does not count for the next start', async () => {
    const workflows = new Map(f.deps().workflows);
    workflows.set('two', {
      repo: 'none',
      cwd: 'scratch',
      choices: {},
      phases: [
        { name: 'a', role: 'slot', skills: [], proposal_skills: [], fresh_base: false },
        { name: 'b', role: 'slot', skills: [], proposal_skills: [], fresh_base: false },
      ],
    });
    const id = await heldIssue([
      'backstube.workflow=two',
      'backstube.phase=b',
      'backstube.status=done',
      'backstube.attempts:=1',
    ]);
    runRow(id, {
      phase: 'a',
      status: 'done',
      handle: 'h-old',
      started_at: '2026-06-01T08:00:00.000Z',
    });
    const first = deps({
      workflows,
      hooks: {
        crashPoint: (a, point) => {
          if (a.kind === 'start_phase' && point === 'run_inserted') throw new Error('crash');
        },
      },
    });
    const [start] = forIssue(await plan(first), id);
    expect(start).toMatchObject({ kind: 'start_phase', resetAttempts: true });
    await expect(executeAction(start as Action, first)).rejects.toThrow('crash');
    expect(listRuns(f.db).at(-1)).toMatchObject({ phase: 'b', status: 'running', handle: null });
    expect(backstubeView(await seen('backstube', id)).attempts).toBe(1);

    const later = { workflows, instanceStartedAt: INSTANCE_2, now: () => new Date(T2) };
    const second = deps({ ...later, tick: 2 });
    const closing = await plan(second);
    expect(forIssue(closing, id)).toMatchObject([{ rule: '2.2', kind: 'close_run' }]);
    expect(forIssue(closing, id)[0]).not.toHaveProperty('attempts');
    await runAll(closing, second);

    const third = deps({ ...later, tick: 3 });
    const restart = await plan(third);
    expect(forIssue(restart, id)).toMatchObject([{ kind: 'start_phase', resetAttempts: true }]);
    await runAll(restart, third);

    expect(backstubeView(await seen('backstube', id)).attempts).toBe(0);
    expect(f.runtime.spawned).toHaveLength(1);
  });
});

describe('expect', () => {
  async function humanSync(): Promise<void> {
    await syncNow(await f.b.context(), noSpawn);
    await syncNow(await f.as('backstube'), noSpawn);
  }

  test('on_hold set by the human between plan and execute: escalate writes nothing', async () => {
    const id = await heldIssue(['backstube.status=failed', 'backstube.attempts:=2']);
    const d = deps();
    const [escalation] = forIssue(await plan(d), id);
    expect(escalation).toMatchObject({ kind: 'escalate', expect: { state: 'in_progress' } });
    await moveIssue(await f.b.context(), id, { to: 'on_hold' });
    await humanSync();

    await executeAction(escalation as Action, d);

    const failed = journal().find((e) => e.action === 'escalate' && e.status === 'failed');
    expect(JSON.parse(failed?.payload_json ?? '')).toMatchObject({ error: { code: 'conflict' } });
    const issue = await seen('backstube', id);
    expect(issue.state).toBe('on_hold');
    expect(issue.blocked_by).toBeUndefined();
  });

  test('on_hold set by the human between plan and execute: resume writes nothing', async () => {
    const owner = await f.b.context();
    const blocker = await f.issue({ title: 'decision' });
    const id = await heldIssue();
    await moveIssue(owner, id, { to: 'blocked', blockedBy: [blocker] });
    await moveIssue(owner, blocker, { to: 'done', force: true });
    await syncNow(owner, noSpawn);
    const d = deps();
    const [resumeAction] = forIssue(await plan(d), id);
    expect(resumeAction).toMatchObject({ kind: 'resume', expect: { state: 'blocked' } });
    await moveIssue(owner, id, { to: 'on_hold' });
    await humanSync();

    await executeAction(resumeAction as Action, d);

    expect(statuses('resume')).toEqual(['started', 'failed']);
    expect((await seen('backstube', id)).state).toBe('on_hold');
  });

  test('a counter reset between plan and execute: book_crash writes nothing', async () => {
    const id = await heldIssue(['backstube.status=running', 'backstube.attempts:=1']);
    const d = deps();
    const [crash] = forIssue(await plan(d), id);
    expect(crash).toMatchObject({ kind: 'book_crash', attempts: 2, expect: { attempts: 1 } });
    await editIssue(await f.b.context(), id, { props: ['backstube.attempts:=0'] });
    await humanSync();

    await executeAction(crash as Action, d);

    expect(statuses('book_crash')).toEqual(['started', 'failed']);
    expect((await seen('backstube', id)).props).toMatchObject({
      'backstube.status': 'running',
      'backstube.attempts': 0,
    });
  });

  test('a stale restart inserts no run and leaves the replaced run running', async () => {
    const id = await heldIssue(['backstube.status=running', 'backstube.attempts:=1']);
    await syncNow(await f.as('backstube'), noSpawn);
    const stale = runRow(id, { started_at: INSTANCE_1 });
    const plan = {
      workflow: 'task',
      workflowSource: 'issue' as const,
      phase: {
        name: 'run',
        role: 'slot' as const,
        skills: [],
        proposal_skills: [],
        fresh_base: false,
      },
      harness: 'fake',
      skills: [],
      choices: [],
    };
    const expect0 = { state: 'in_progress' as const, status: 'running' as const, round: 0 };

    await executeAction(
      {
        rule: '2.8',
        kind: 'restart',
        issue: id,
        run: stale.id,
        slot: 'bs-w1',
        plan,
        expect: { ...expect0, attempts: 0 },
      },
      deps(),
    );

    expect(statuses('restart')).toEqual(['started', 'failed']);
    expect(listRuns(f.db)).toEqual([stale]);
    expect(f.runtime.spawned).toEqual([]);
  });
});

describe('restart', () => {
  test('a restart that ends in a hold still closes the old run as killed', async () => {
    const id = await heldIssue(['backstube.workflow=direct', 'backstube.repo=webapp']);
    await syncNow(await f.as('backstube'), noSpawn);
    const stale = runRow(id, { phase: 'build', started_at: INSTANCE_1 });
    const plan = {
      workflow: 'direct',
      workflowSource: 'issue' as const,
      phase: {
        name: 'build',
        role: 'slot' as const,
        skills: [],
        proposal_skills: [],
        fresh_base: false,
      },
      harness: 'fake',
      skills: [],
      choices: [],
    };

    await executeAction(
      { rule: '2.8', kind: 'restart', issue: id, run: stale.id, slot: 'bs-w1', plan },
      deps(),
    );

    expect(runOf(stale.id)).toMatchObject({ status: 'killed', ended_at: T1 });
    expect(listRuns(f.db)).toHaveLength(1);
    expect((await seen('backstube', id)).state).toBe('on_hold');
  });

  test('reset_phase writes the first phase, clears the status and comments', async () => {
    const id = await heldIssue([
      'backstube.workflow=direct',
      'backstube.phase=spec',
      'backstube.status=failed',
      'backstube.attempts=1',
    ]);

    await executeAction(
      {
        rule: '3.1',
        kind: 'reset_phase',
        issue: id,
        from: 'spec',
        to: 'build',
        workflow: 'direct',
      },
      deps(),
    );

    await syncNow(await f.as('backstube'), noSpawn);
    const issue = await seen('backstube', id);
    expect(issue.state).toBe('in_progress');
    expect(issue.props).toMatchObject({ 'backstube.phase': 'build', 'backstube.attempts': '1' });
    expect(issue.props).not.toHaveProperty('backstube.status');
    const comments = await listIssueComments(await f.as('backstube'), id);
    expect(comments.at(-1)?.body.trim()).toBe(
      "Phase 'spec' does not exist in workflow 'direct'; reset to its first phase 'build'. No attempt was counted.",
    );
  });

  test('a hold of 2.8 closes the stale run as killed once the hold stands', async () => {
    const id = await heldIssue();
    await syncNow(await f.as('backstube'), noSpawn);
    const stale = runRow(id, { started_at: INSTANCE_1 });

    await executeAction(
      { rule: '2.8', kind: 'hold', issue: id, run: stale.id, reason: 'Unknown phase.' },
      deps(),
    );

    expect(runOf(stale.id)).toMatchObject({ status: 'killed', ended_at: T1 });
    expect((await seen('backstube', id)).state).toBe('on_hold');
  });

  test('a restart after a run 2.1 ended keeps that run as it was', async () => {
    const id = await heldIssue();
    await syncNow(await f.as('backstube'), noSpawn);
    const ended = runRow(id, { handle: 'gone', status: 'killed' });
    updateRun(f.db, ended.id, { ended_at: INSTANCE_2 });
    const plan = {
      workflow: 'task',
      workflowSource: 'issue' as const,
      phase: {
        name: 'run',
        role: 'slot' as const,
        skills: [],
        proposal_skills: [],
        fresh_base: false,
      },
      harness: 'fake',
      skills: [],
      choices: [],
    };

    await executeAction(
      { rule: '2.8', kind: 'restart', issue: id, run: ended.id, slot: 'bs-w1', plan },
      deps(),
    );

    expect(runOf(ended.id)).toMatchObject({ status: 'killed', ended_at: INSTANCE_2 });
    expect(f.runtime.spawned).toHaveLength(1);
  });
});

describe('claim', () => {
  test('a crash after the claim push leads to exactly one start_phase and no second claim', async () => {
    const id = await f.issue({ title: 'todo', state: 'todo', props: [TASK] });
    f.order('issue', id);
    const first = deps({
      hooks: {
        crashPoint: (a, point) => {
          if (a.kind === 'claim' && point === 'claimed') throw new Error('crash');
        },
      },
    });
    const actions = await plan(first);
    expect(actions).toMatchObject([{ rule: '3.2', kind: 'claim', slot: 'bs-w1' }]);
    await expect(executeAction(actions[0] as Action, first)).rejects.toThrow('crash');
    expect(statuses('claim')).not.toContain('succeeded');

    const second = deps({ tick: 2 });
    const next = await plan(second);
    expect(next.filter((a) => a.kind === 'claim')).toEqual([]);
    expect(forIssue(next, id)).toMatchObject([{ rule: '3.1', kind: 'start_phase', slot: 'bs-w1' }]);
    await runAll(next, second);

    expect(f.runtime.spawned.map((s) => s.issue)).toEqual([id]);
    expect((await seen('backstube', id)).assignee).toBe('bs-w1');
  });

  test('two slots in sync mode manual claim one ready issue exactly once', async () => {
    f.db.close();
    f = await loopFixture({ slots: ['bs-w1', 'bs-w2'], script: () => ({ kind: 'hang' }) });
    // Vor dem ersten Kontext einer Rolle: Alle Arbeitskopien dieses Hosts laufen `manual`.
    await updateUserConfig(f.b.homes.backeHome, () => [
      { path: ['backlogs', 'acme', 'sync', 'mode'], value: 'manual' },
    ]);
    await createSprint(await f.b.context(), { slug: 's1' });
    const id = await f.issue({ title: 'todo', state: 'todo', sprints: ['s1'], props: [TASK] });
    f.order('sprint', 's1');
    const d = deps();
    const actions = await plan(d);
    expect(actions.filter((a) => a.kind === 'claim').map((a) => a.slot)).toEqual([
      'bs-w1',
      'bs-w2',
    ]);

    await runAll(actions, d);

    expect(f.runtime.spawned.map((s) => [s.slot, s.issue])).toEqual([['bs-w1', id]]);
    expect(statuses('claim')).toEqual(['started', 'succeeded', 'started', 'skipped']);
    expect((await seen('backstube', id)).assignee).toBe('bs-w1');
  });

  test('two slots in sync mode manual claim the issue of an issue order exactly once', async () => {
    f.db.close();
    f = await loopFixture({ slots: ['bs-w1', 'bs-w2'], script: () => ({ kind: 'hang' }) });
    await updateUserConfig(f.b.homes.backeHome, () => [
      { path: ['backlogs', 'acme', 'sync', 'mode'], value: 'manual' },
    ]);
    const id = await f.issue({ title: 'todo', state: 'todo', props: [TASK] });
    f.order('issue', id);
    const d = deps();
    const actions = await plan(d);
    expect(actions.filter((a) => a.kind === 'claim').map((a) => a.slot)).toEqual([
      'bs-w1',
      'bs-w2',
    ]);

    await runAll(actions, d);

    expect(f.runtime.spawned.map((s) => [s.slot, s.issue])).toEqual([['bs-w1', id]]);
    expect(statuses('claim')).toEqual(['started', 'succeeded', 'started', 'skipped']);
    expect((await seen('backstube', id)).assignee).toBe('bs-w1');
  });

  test('two slots without a remote share the local hub and claim one ready issue exactly once', async () => {
    f.db.close();
    f = await loopFixture({
      slots: ['bs-w1', 'bs-w2'],
      remote: false,
      script: () => ({ kind: 'hang' }),
    });
    await createSprint(await f.b.context(), { slug: 's1' });
    const id = await f.issue({ title: 'todo', state: 'todo', sprints: ['s1'], props: [TASK] });
    f.order('sprint', 's1');
    const d = deps();

    await runAll(await plan(d), d);

    expect(f.runtime.spawned.map((s) => [s.slot, s.issue])).toEqual([['bs-w1', id]]);
    expect(statuses('claim')).toEqual(['started', 'succeeded', 'started', 'skipped']);
  });

  test('a sprint order claims the next issue and starts its phase in the same tick', async () => {
    await createSprint(await f.b.context(), { slug: 's1' });
    const id = await f.issue({ title: 'todo', state: 'todo', sprints: ['s1'], props: [TASK] });
    f.order('sprint', 's1');
    const d = deps();

    await runAll(await plan(d), d);

    expect(statuses('claim')).toEqual(['started', 'succeeded']);
    expect(journal().filter((e) => e.action === 'start_phase')).toMatchObject([
      { rule: '3.2', status: 'started', issue_id: id },
      { rule: '3.2', status: 'succeeded', issue_id: id },
    ]);
    expect((await seen('bs-w1', id)).state).toBe('in_progress');
    expect(f.runtime.spawned.map((s) => [s.issue, s.slot])).toEqual([[id, 'bs-w1']]);
  });

  test('an issue order claims a ready sub-issue; an unknown workflow holds it', async () => {
    const top = await f.issue({ title: 'top', state: 'todo' });
    const child = await f.issue({
      title: 'child',
      state: 'todo',
      parent: top,
      props: ['backstube.workflow=nope'],
    });
    const order = f.order('issue', top);
    // `backstube` kennt das Issue schon vor dem Claim, als `todo`.
    await syncNow(await f.as('backstube'), noSpawn);
    const d = deps();

    await executeAction(
      { rule: '3.2', kind: 'claim', slot: 'bs-w1', orders: [order], exclude: [] },
      d,
    );

    expect((await seen('bs-w1', child)).assignee).toBe('bs-w1');
    expect((await seen('bs-w1', top)).assignee).toBeUndefined();
    expect(statuses('hold')).toEqual(['started', 'succeeded']);
    // Der Hold schreibt gegen den Stand nach dem Claim: Der nächste Sync spielt ihn ohne Konflikt.
    const round = await syncNow(await f.as('backstube'), noSpawn);
    expect(round.conflicts).toEqual([]);
    expect((await seen('backstube', child)).state).toBe('on_hold');
    expect(f.runtime.spawned).toEqual([]);
  });

  test('an issue order with level top claims the root, not a leaf', async () => {
    const top = await f.issue({ title: 'top', state: 'todo', props: [TASK] });
    const child = await f.issue({ title: 'child', state: 'todo', parent: top });
    const order = insertOrder(f.db, { kind: 'issue', ref: top, level: 'top' }).id;

    await executeAction(
      { rule: '3.2', kind: 'claim', slot: 'bs-w1', orders: [order], exclude: [] },
      deps(),
    );

    expect((await seen('bs-w1', top)).assignee).toBe('bs-w1');
    expect((await seen('bs-w1', child)).assignee).toBeUndefined();
  });

  describe('level top with a split issue (backstube.md §2.5.5)', () => {
    /** Ein aufgeteiltes Issue im Sprint `s1`: wartet in Phase `close` auf seine Teile. */
    async function splitIssue(title = 'split'): Promise<string> {
      return f.issue({
        title,
        state: 'todo',
        sprints: ['s1'],
        props: [TASK, 'backstube.phase=close', 'backstube.status=done'],
      });
    }
    const claimTop = async (orderId: number, exclude: string[] = []) =>
      executeAction(
        { rule: '3.2', kind: 'claim', slot: 'bs-w1', orders: [orderId], exclude },
        deps(),
      );
    const topOrder = () => insertOrder(f.db, { kind: 'sprint', ref: 's1', level: 'top' }).id;

    test('level top claims the first ready part of a split issue', async () => {
      await createSprint(await f.b.context(), { slug: 's1' });
      const top = await splitIssue();
      const other = await f.issue({
        title: 'other',
        state: 'todo',
        sprints: ['s1'],
        props: [TASK],
      });
      const part = await f.issue({ title: 'part', state: 'todo', parent: top, props: [TASK] });
      const order = topOrder();

      await claimTop(order);

      expect((await seen('bs-w1', part)).assignee).toBe('bs-w1');
      expect((await seen('bs-w1', top)).assignee).toBeUndefined();
      expect((await seen('bs-w1', other)).assignee).toBeUndefined();
    });

    test('level top falls back to next when no part is ready; the split issue itself stays excluded', async () => {
      await createSprint(await f.b.context(), { slug: 's1' });
      const top = await splitIssue();
      const part = await f.issue({ title: 'part', state: 'todo', parent: top, props: [TASK] });
      await moveIssue(await f.b.context(), part, { to: 'done' });
      const other = await f.issue({
        title: 'other',
        state: 'todo',
        sprints: ['s1'],
        props: [TASK],
      });
      const order = topOrder();

      // Wie in der Produktion: Regel 3.2 schließt Issues auf Phase `close` aus, den Abschluss
      // übernimmt Regel 2.6.
      await claimTop(order, [top]);

      expect((await seen('bs-w1', top)).assignee).toBeUndefined();
      expect((await seen('bs-w1', other)).assignee).toBe('bs-w1');
    });

    test('a part with an open dependency is skipped', async () => {
      await createSprint(await f.b.context(), { slug: 's1' });
      const top = await splitIssue();
      const first = await f.issue({ title: 'first', state: 'todo', parent: top, props: [TASK] });
      const second = await f.issue({
        title: 'second',
        state: 'todo',
        parent: top,
        deps: [first],
        props: [TASK],
      });
      const order = topOrder();

      await claimTop(order, [first, top]);

      expect((await seen('bs-w1', second)).assignee).toBeUndefined();
      expect((await seen('bs-w1', first)).assignee).toBeUndefined();
      expect((await seen('bs-w1', top)).assignee).toBeUndefined();
    });

    test('a part is claimed in rank order and excluded parts are passed over', async () => {
      await createSprint(await f.b.context(), { slug: 's1' });
      const top = await splitIssue();
      const first = await f.issue({ title: 'first', state: 'todo', parent: top, props: [TASK] });
      const second = await f.issue({ title: 'second', state: 'todo', parent: top, props: [TASK] });
      const order = topOrder();

      await claimTop(order, [first]);

      expect((await seen('bs-w1', second)).assignee).toBe('bs-w1');
      expect((await seen('bs-w1', first)).assignee).toBeUndefined();
    });
  });

  test('a sub-issue below a human-held ancestor is passed over, the next order claims', async () => {
    const owner = await f.b.context();
    await createSprint(owner, { slug: 's1' });
    const root = await f.issue({ title: 'root', state: 'in_progress', assignee: f.cfg.human });
    const child = await f.issue({ title: 'child', state: 'todo', parent: root, props: [TASK] });
    const other = await f.issue({ title: 'other', state: 'todo', sprints: ['s1'], props: [TASK] });
    const o1 = f.order('issue', root);
    const o2 = f.order('sprint', 's1');

    await executeAction(
      { rule: '3.2', kind: 'claim', slot: 'bs-w1', orders: [o1, o2], exclude: [] },
      deps(),
    );

    expect(statuses('claim')).toEqual(['started', 'succeeded']);
    expect((await seen('bs-w1', child)).assignee).toBeUndefined();
    expect((await seen('bs-w1', other)).assignee).toBe('bs-w1');
  });

  test('a self-resumed own issue on waiting restarts its phase and the slot claims nothing', async () => {
    await createSprint(await f.b.context(), { slug: 's1' });
    const id = await f.issue({
      title: 'waiting',
      state: 'in_progress',
      assignee: 'bs-w1',
      sprints: ['s1'],
      props: [TASK, 'backstube.status=waiting'],
    });
    f.order('sprint', 's1');
    const d = deps();
    const actions = await plan(d);
    expect(actions).toMatchObject([{ rule: '3.1', kind: 'start_phase', issue: id, slot: 'bs-w1' }]);

    await runAll(actions, d);

    expect(statuses('claim')).toEqual([]);
    expect(statuses('start_phase')).toEqual(['started', 'succeeded']);
    expect(f.runtime.spawned).toHaveLength(1);
    expect(backstubeView(await seen('backstube', id)).status).toBe('running');
  });

  test('a stuck order claims as well (backstube.md §2.3.3)', async () => {
    await createSprint(await f.b.context(), { slug: 's1' });
    const id = await f.issue({ title: 'answered', state: 'todo', sprints: ['s1'] });
    const order = f.order('sprint', 's1');
    setOrderState(f.db, order, 'stuck');

    await executeAction(
      { rule: '3.2', kind: 'claim', slot: 'bs-w1', orders: [order], exclude: [] },
      deps(),
    );

    expect((await seen('bs-w1', id)).assignee).toBe('bs-w1');
  });

  test('a project order claims; excluded issues are passed over', async () => {
    await createProject(await f.b.context(), { path: 'p1' });
    const skipped = await f.issue({ title: 'a', state: 'todo', projects: ['p1'], props: [TASK] });
    const picked = await f.issue({ title: 'b', state: 'todo', projects: ['p1'], props: [TASK] });
    const order = f.order('project', 'p1');
    const d = deps();

    await executeAction(
      { rule: '3.2', kind: 'claim', slot: 'bs-w1', orders: [order], exclude: [skipped] },
      d,
    );

    expect((await seen('bs-w1', picked)).assignee).toBe('bs-w1');
    expect((await seen('bs-w1', skipped)).assignee).toBeUndefined();
  });

  test('without a candidate in any order exactly one skipped entry is written', async () => {
    await createSprint(await f.b.context(), { slug: 's1' });
    const done = await f.issue({ title: 'done', state: 'todo' });
    await moveIssue(await f.b.context(), done, { to: 'done' });
    const o1 = f.order('sprint', 's1');
    const o2 = f.order('issue', done);

    await executeAction(
      { rule: '3.2', kind: 'claim', slot: 'bs-w1', orders: [o1, o2, 999], exclude: [] },
      deps(),
    );

    expect(statuses('claim')).toEqual(['started', 'skipped']);
    expect(journal().filter((e) => e.status === 'skipped')).toHaveLength(1);
  });
});

describe('claim in mode repo', () => {
  test('a repo with a session gets no start after the claim; the issue stays claimed', async () => {
    f.db.close();
    f = await loopFixture({ slots: ['bs-w1', 'bs-w2'], script: () => ({ kind: 'hang' }) });
    await createSprint(await f.b.context(), { slug: 's1' });
    const props = [TASK, 'backstube.repo=webapp'];
    const first = await f.issue({ title: 'one', state: 'todo', sprints: ['s1'], props });
    const second = await f.issue({ title: 'two', state: 'todo', sprints: ['s1'], props });
    f.order('sprint', 's1');
    const d = deps({
      workdirs: {
        prepare: async () => ({ cwd: '/x', addDirs: [], repo: 'webapp' }),
        cleanup: async () => [],
        traces: async () => ({ dirs: new Set(), branches: new Set() }),
      },
    });

    await runAll(await plan(d), d);

    // Welches der beiden Issues der Claim zuerst bekommt, entscheidet der Rang, nicht der Test.
    expect(f.runtime.spawned).toHaveLength(1);
    expect(f.runtime.spawned[0]?.slot).toBe('bs-w1');
    const started = f.runtime.spawned[0]?.issue as string;
    expect([first, second]).toContain(started);
    expect(statuses('claim')).toEqual(['started', 'succeeded', 'started', 'succeeded']);
    expect(statuses('start_phase')).toEqual(['started', 'succeeded']);
    const waiting = await seen('backstube', started === first ? second : first);
    expect(waiting.assignee).toBe('bs-w2');
    expect(waiting.state).toBe('in_progress');
  });
});

describe('escalate', () => {
  test('creates a decision for the human and blocks the issue on it, assignee unchanged', async () => {
    const owner = await f.b.context();
    await createSprint(owner, { slug: 's1' });
    await createProject(owner, { path: 'p1' });
    const id = await f.issue({
      title: 'stuck',
      assignee: 'bs-w1',
      state: 'in_progress',
      sprints: ['s1'],
      projects: ['p1'],
      props: [TASK, 'backstube.status=failed', 'backstube.attempts:=2'],
    });
    const d = deps();
    const actions = await plan(d);
    expect(forIssue(actions, id)).toMatchObject([
      { rule: '2.4', kind: 'escalate', issue: id, reason: 'attempts', count: 2 },
    ]);

    await runAll(actions, d);

    const issue = await seen('backstube', id);
    expect(issue.state).toBe('blocked');
    expect(issue.assignee).toBe('bs-w1');
    const [decisionId] = issue.blocked_by ?? [];
    const decision = await seen('backstube', decisionId as string);
    expect(decision).toMatchObject({
      assignee: f.cfg.human,
      creator: 'backstube',
      type: 'decision',
      decision: { options: escalationOptions(id), recommended: 'continue' },
      projects: ['p1'],
      sprints: ['s1'],
    });
    expect(decision.title).toContain(id);
    expect(decision.decision).not.toHaveProperty('own');
    expect(decision.props).toBeUndefined();
    expect(escalationOptions(id).map((o) => o.key)).toEqual(['continue', 'hold']);
    const comments = await listIssueComments(await f.as('backstube'), id);
    expect(comments.at(-1)?.body).toContain('failed 2 times');
    const done = journal().find((e) => e.action === 'escalate' && e.status === 'succeeded');
    expect(JSON.parse(done?.payload_json ?? '')).toEqual({ decision: decisionId });
  });

  describe('notification', () => {
    const recording = () => {
      const notices: Notice[] = [];
      return { notices, notify: async (n: Notice) => void notices.push(n) };
    };

    test('escalate notifies escalated once after the batch', async () => {
      const id = await heldIssue();
      const r = recording();

      await executeAction(
        { rule: '2.4', kind: 'escalate', issue: id, reason: 'attempts', count: 2, order: 5 },
        deps({ notify: r.notify }),
      );

      expect((await seen('backstube', id)).state).toBe('blocked');
      expect(r.notices).toEqual([
        { event: 'escalated', rule: '2.4', issue: id, order: 5, text: expect.stringContaining(id) },
      ]);
    });

    test('an escalate whose batch fails notifies nothing', async () => {
      const id = await heldIssue();
      const r = recording();

      const ok = await executeAction(
        {
          rule: '2.4',
          kind: 'escalate',
          issue: id,
          reason: 'attempts',
          count: 2,
          expect: { state: 'blocked', attempts: 0, round: 0 },
        },
        deps({ notify: r.notify }),
      );

      expect(ok).toBe(false);
      expect(r.notices).toEqual([]);
    });

    test('a failing notify does not fail the action', async () => {
      const id = await heldIssue();
      const d = deps({
        notify: async () => {
          throw new Error('boom');
        },
      });

      const ok = await executeAction(
        { rule: '2.4', kind: 'escalate', issue: id, reason: 'attempts', count: 2 },
        d,
      );

      expect(ok).toBe(true);
      expect((await seen('backstube', id)).state).toBe('blocked');
    });
  });

  describe('announce_questions (backstube.md §2.9.3 Punkt 2.12)', () => {
    const recording = () => {
      const notices: Notice[] = [];
      return { notices, notify: async (n: Notice) => void notices.push(n) };
    };
    const D1 = 'bck-00d1';
    const D2 = 'bck-00d2';

    test('announce_questions writes ask_seen and notifies question with the issue and its decisions', async () => {
      const id = await heldIssue();
      const r = recording();

      const ok = await executeAction(
        {
          rule: '2.12',
          kind: 'announce_questions',
          issue: id,
          decisions: [D1, D2],
          notify: true,
          order: 3,
          expect: { state: 'in_progress', attempts: 0, round: 0 },
        },
        deps({ notify: r.notify }),
      );

      expect(ok).toBe(true);
      expect(JSON.parse(kvGet(f.db, `ask_seen:${id}`) as string)).toEqual([D1, D2]);
      expect(r.notices).toEqual([
        {
          event: 'question',
          rule: '2.12',
          issue: id,
          order: 3,
          text: expect.stringContaining(id),
        },
      ]);
      expect(r.notices[0]?.text).toContain('held');
      expect(r.notices[0]?.text).toContain(`${D1}, ${D2}`);
      expect(statuses('announce_questions')).toEqual(['started', 'succeeded']);
      expect(journal().find((e) => e.action === 'announce_questions')?.rule).toBe('2.12');
    });

    test('the notice names only the decisions the last announcement did not cover', async () => {
      const id = await heldIssue();
      kvSet(f.db, `ask_seen:${id}`, JSON.stringify([D1]));
      const r = recording();

      await executeAction(
        { rule: '2.12', kind: 'announce_questions', issue: id, decisions: [D1, D2], notify: true },
        deps({ notify: r.notify }),
      );

      expect(r.notices[0]?.text).toContain(D2);
      expect(r.notices[0]?.text).not.toContain(D1);
    });

    test('announce_questions without notify writes ask_seen only', async () => {
      const id = await heldIssue();
      const r = recording();

      await executeAction(
        { rule: '2.12', kind: 'announce_questions', issue: id, decisions: [D1], notify: false },
        deps({ notify: r.notify }),
      );

      expect(JSON.parse(kvGet(f.db, `ask_seen:${id}`) as string)).toEqual([D1]);
      expect(r.notices).toEqual([]);
    });

    test('a question whose title cannot be read still sends the notice with the issue ID', async () => {
      const id = await heldIssue();
      const r = recording();
      let reads = 0;
      const ok = await executeAction(
        { rule: '2.12', kind: 'announce_questions', issue: id, decisions: [D1], notify: true },
        deps({
          as: async (role) => {
            // Der einzige Zugriff dieser Aktion ist das Lesen des Titels.
            if (++reads === 1) throw new BackeError('not_found', 'gone');
            return f.as(role);
          },
          notify: r.notify,
        }),
      );

      expect(ok).toBe(true);
      expect(r.notices).toMatchObject([{ event: 'question', issue: id }]);
      expect(r.notices[0]?.text).toContain(id);
    });

    test('ask_seen is written even when notify fails', async () => {
      const id = await heldIssue();
      const d = deps({
        notify: async () => {
          throw new Error('boom');
        },
      });

      const ok = await executeAction(
        { rule: '2.12', kind: 'announce_questions', issue: id, decisions: [D1], notify: true },
        d,
      );

      expect(ok).toBe(true);
      expect(JSON.parse(kvGet(f.db, `ask_seen:${id}`) as string)).toEqual([D1]);
    });

    test('forget_questions deletes ask_seen', async () => {
      const id = await heldIssue();
      kvSet(f.db, `ask_seen:${id}`, JSON.stringify([D1]));

      await executeAction({ rule: '2.12', kind: 'forget_questions', issue: id }, deps());

      expect(kvGet(f.db, `ask_seen:${id}`)).toBeUndefined();
      expect(statuses('forget_questions')).toEqual(['started', 'succeeded']);
    });
  });

  test('review_rounds names the round limit in the comment', async () => {
    const id = await heldIssue();

    await executeAction(
      { rule: '2.4', kind: 'escalate', issue: id, reason: 'review_rounds', count: 3 },
      deps(),
    );

    const comments = await listIssueComments(await f.as('backstube'), id);
    expect(comments.at(-1)?.body).toContain('review round');
  });
  test.each([
    ['repeated', 'the same error as the round before'],
    ['oscillation', 'an error of an earlier round'],
    ['integrate_rounds', 'limit of 3 integrate rounds'],
  ] as const)(
    '%s names reason, round, fingerprint and attachments and marks the row',
    async (reason, text) => {
      const id = await heldIssue();
      insertFailure(f.db, {
        issue_id: id,
        round: 1,
        kind: 'conflict',
        fingerprint: 'sha256:aaa',
        feedback: 'integrate-1.json',
      });
      const job = insertMergeJob(f.db, { issue_id: id, repo: 'r', target: 'default', branch: 'b' });
      updateMergeJob(f.db, job.id, { status: 'verify_failed', log_ref: `verify-${job.id}.log` });
      const row = insertFailure(f.db, {
        issue_id: id,
        round: 4,
        kind: 'verify_failed',
        fingerprint: 'sha256:bbb',
        merge_job_id: job.id,
      });

      await executeAction(
        {
          rule: '2.4',
          kind: 'escalate',
          issue: id,
          reason,
          count: 4,
          fingerprint: 'sha256:bbb',
          failure: row.id,
        },
        deps(),
      );

      const body = (await listIssueComments(await f.as('backstube'), id)).at(-1)?.body ?? '';
      expect(body).toContain(reason);
      expect(body).toContain(text);
      expect(body).toContain('round 4');
      expect(body).toContain('sha256:bbb');
      expect(body).toContain('integrate-1.json');
      expect(body).toContain(`verify-${job.id}.log`);
      expect(kvGet(f.db, `failure_escalated:${row.id}`)).toBeDefined();
      expect((await seen('backstube', id)).state).toBe('blocked');
    },
  );
});

describe('start_integrate (backstube.md §2.6.4, §2.7.1)', () => {
  let mf: MergeFixture;

  /** Issue nach einem gescheiterten Job: Phase `merge`, `done`, State `review`, im Slot `bs-w1`. */
  async function failedJob(props: string[] = []): Promise<void> {
    mf = await mergeFixture({ assignee: 'bs-w1', props: ['backstube.status=done', ...props] });
    f = mf;
  }

  const tip = () => mf.git(mf.worktree, 'rev-parse', 'HEAD');

  /** Commits der Arbeitskopie von `backstube` seit `from`, älteste zuerst. */
  async function subjectsSince(from: string): Promise<string[]> {
    const { root } = await openSnapshot(await mf.as('backstube'));
    const { stdout } = await git(['log', '--reverse', '--format=%s', `${from}..HEAD`], {
      cwd: root as string,
    });
    return stdout.split('\n').filter((l) => l !== '');
  }

  async function headOfBackstube(): Promise<string> {
    const { root } = await openSnapshot(await mf.as('backstube'));
    return (await git(['rev-parse', 'HEAD'], { cwd: root as string })).stdout.trim();
  }

  async function feedbackOf(name: string): Promise<Record<string, unknown>> {
    const attachment = await getAttachment(await mf.as('backstube'), mf.id, name);
    return JSON.parse(await readFile((attachment as { path: string }).path, 'utf8'));
  }

  test('conflict: attachment before the batch, markers in the worktree, feedback set, in_progress with round + 1', async () => {
    await failedJob();
    await mf.humanCommit('feature.txt', 'human\n');
    const base = await mf.git(mf.clone, 'rev-parse', 'main');
    updateMergeJob(mf.db, mf.jobId, { status: 'conflict', base_sha: base });
    const row = insertFailure(mf.db, {
      issue_id: mf.id,
      round: 1,
      kind: 'conflict',
      fingerprint: 'sha256:aaa',
      merge_job_id: mf.jobId,
    });
    const d = mf.deps();
    const actions = forIssue(await plan(d), mf.id);
    expect(actions).toMatchObject([{ rule: '3.1', kind: 'start_integrate', failure: row.id }]);
    const before = await tip();
    const backlogBefore = await headOfBackstube();

    expect(await executeAction(actions[0] as Action, d)).toBe(true);

    expect(kvGet(mf.db, `integrate_head:${mf.id}`)).toBe(before);
    expect(await readFile(join(mf.worktree, 'feature.txt'), 'utf8')).toContain('<<<<<<<');
    const feedback = await feedbackOf('integrate-1.json');
    expect(Object.keys(feedback).sort()).toEqual(
      ['base', 'files', 'fingerprint', 'history', 'kind', 'round', 'since', 'summary'].sort(),
    );
    expect(feedback).toMatchObject({
      kind: 'conflict',
      round: 1,
      base: base.slice(0, 7),
      files: ['feature.txt'],
      fingerprint: 'sha256:aaa',
      history: [],
      since: [],
    });
    expect(feedback.summary).toContain('feature.txt');
    expect(listFailures(mf.db, mf.id)[0]?.feedback).toBe('integrate-1.json');
    const issue = await mf.read(mf.id);
    expect(issue.state).toBe('in_progress');
    expect(issue.props).toMatchObject({
      'backstube.phase': 'integrate',
      'backstube.round': 1,
      'backstube.attempts': 0,
      'backstube.status': 'running',
    });
    const [spawned] = mf.runtime.spawned;
    expect(spawned?.prompt).toContain(
      'phase `integrate`, next phase `review`, state after `review`, human `spw`, triage `bs-triage`.',
    );
    expect(spawned?.cwd).toBe(mf.worktree);
    const subjects = await subjectsSince(backlogBefore);
    const attached = subjects.findIndex((l) => l.startsWith('attach add'));
    const batch = subjects.findIndex((l) => l.startsWith('batch:'));
    expect(attached).toBeGreaterThanOrEqual(0);
    expect(batch).toBeGreaterThan(attached);
  });

  test('verify_failed: summary, files and log from the verify log, history and since from the target', async () => {
    await failedJob(['backstube.round:=1']);
    await writeFile(join(mf.clone, 'other.txt'), 'other\n');
    await mf.git(mf.clone, 'add', 'other.txt');
    await mf.git(mf.clone, 'commit', '-q', '-m', 'Other\n\nBacke-Issue: bck-zzzzz');
    await mf.git(mf.clone, 'push', '-q', 'origin', 'main');
    const log = `verify-${mf.jobId}.log`;
    await addAttachment(await mf.as('backstube'), mf.id, {
      name: log,
      source: {
        kind: 'file',
        fileName: log,
        content: Buffer.from('$ pnpm test\nsrc/app.ts:12:3 error: boom\n', 'utf8'),
      },
    });
    updateMergeJob(mf.db, mf.jobId, {
      status: 'verify_failed',
      base_sha: 'abcdef0123456789',
      log_ref: log,
    });
    insertFailure(mf.db, {
      issue_id: mf.id,
      round: 1,
      kind: 'conflict',
      fingerprint: 'sha256:old',
      feedback: 'integrate-1.json',
    });
    insertFailure(mf.db, {
      issue_id: mf.id,
      round: 2,
      kind: 'verify_failed',
      fingerprint: 'sha256:new',
      merge_job_id: mf.jobId,
    });
    const d = mf.deps();
    const [action] = forIssue(await plan(d), mf.id);
    expect(action).toMatchObject({ kind: 'start_integrate' });
    const before = await tip();

    expect(await executeAction(action as Action, d)).toBe(true);

    expect(await feedbackOf('integrate-2.json')).toEqual({
      kind: 'verify_failed',
      round: 2,
      base: 'abcdef0',
      files: ['src/app.ts'],
      summary: '$ pnpm test\nsrc/app.ts:12:3 error: boom\n',
      fingerprint: 'sha256:new',
      history: [{ round: 1, kind: 'conflict', fingerprint: 'sha256:old' }],
      since: ['bck-zzzzz'],
      log,
    });
    // Sauber gemergt: der Ziel-Branch steckt im Issue-Branch, die alte Spitze steht in `kv`.
    expect(existsSync(join(mf.worktree, 'other.txt'))).toBe(true);
    expect(kvGet(mf.db, `integrate_head:${mf.id}`)).toBe(before);
    expect((await mf.read(mf.id)).props).toMatchObject({ 'backstube.round': 2 });
  });

  test('after a crash between batch and feedback the next attempt only sets feedback and starts', async () => {
    await failedJob();
    await mf.humanCommit('feature.txt', 'human\n');
    updateMergeJob(mf.db, mf.jobId, { status: 'conflict' });
    const row = insertFailure(mf.db, {
      issue_id: mf.id,
      round: 1,
      kind: 'conflict',
      fingerprint: 'sha256:aaa',
      merge_job_id: mf.jobId,
    });
    const d = mf.deps();
    const [action] = forIssue(await plan(d), mf.id);
    await executeAction(action as Action, d);
    // Der Abbruch: `feedback` fehlt noch, die Session lief nie.
    mf.db.prepare('UPDATE failures SET feedback = NULL WHERE id = ?').run(row.id);
    for (const r of listRuns(mf.db)) updateRun(mf.db, r.id, { status: 'done', ended_at: T1 });
    await editIssue(await mf.b.context(), mf.id, { props: ['backstube.status=done'] });
    const head = kvGet(mf.db, `integrate_head:${mf.id}`);

    const [again] = forIssue(await plan(d), mf.id);
    expect(again).toMatchObject({ kind: 'start_integrate', failure: row.id });
    expect(await executeAction(again as Action, d)).toBe(true);

    expect(listFailures(mf.db, mf.id)[0]?.feedback).toBe('integrate-1.json');
    expect((await mf.read(mf.id)).props).toMatchObject({
      'backstube.round': 1,
      'backstube.status': 'running',
    });
    expect(kvGet(mf.db, `integrate_head:${mf.id}`)).toBe(head);
    expect(mf.runtime.spawned).toHaveLength(2);
  });

  /** Zeile `conflict` ohne `feedback` und die geplante Aktion `start_integrate` dafür. */
  async function pendingConflict(): Promise<{ row: number; action: Action }> {
    updateMergeJob(mf.db, mf.jobId, { status: 'conflict' });
    const row = insertFailure(mf.db, {
      issue_id: mf.id,
      round: 1,
      kind: 'conflict',
      fingerprint: 'sha256:aaa',
      merge_job_id: mf.jobId,
    });
    const [action] = forIssue(await plan(mf.deps()), mf.id);
    expect(action).toMatchObject({ kind: 'start_integrate', failure: row.id });
    return { row: row.id, action: action as Action };
  }

  test('files in the worktree the merge would overwrite: on_hold naming them, nothing merged, no feedback', async () => {
    await failedJob();
    await mf.humanCommit('new.txt', 'main\n');
    await writeFile(join(mf.worktree, 'new.txt'), 'session leftover\n');
    kvSet(mf.db, `integrate_head:${mf.id}`, 'earlier');
    const before = await tip();
    const { row, action } = await pendingConflict();

    expect(await executeAction(action, mf.deps())).toBe(true);

    expect(await tip()).toBe(before);
    expect(await readFile(join(mf.worktree, 'new.txt'), 'utf8')).toBe('session leftover\n');
    expect(kvGet(mf.db, `integrate_head:${mf.id}`)).toBe('earlier');
    expect(listFailures(mf.db, mf.id).find((f) => f.id === row)?.feedback).toBeNull();
    const issue = await mf.read(mf.id);
    expect(issue.state).toBe('on_hold');
    expect(issue.props?.['backstube.phase']).toBe('merge');
    const comments = await listIssueComments(await mf.as('backstube'), mf.id);
    expect(comments.at(-1)?.body).toContain('would overwrite files in its worktree: new.txt');
    expect(mf.runtime.spawned).toEqual([]);
  });

  test('unexpected errors of the sync in a row: counted per row, on_hold at limits.attempts with the first line', async () => {
    await failedJob();
    const { row, action } = await pendingConflict();
    const remote = mf.remote as string;
    await rename(remote, `${remote}.off`);

    expect(await executeAction(action, mf.deps())).toBe(false);
    expect(kvGet(mf.db, `integrate_errors:${row}`)).toBe('1');
    expect((await mf.read(mf.id)).state).toBe('review');

    expect(await executeAction(action, mf.deps())).toBe(true);

    expect(kvGet(mf.db, `integrate_errors:${row}`)).toBeUndefined();
    expect((await mf.read(mf.id)).state).toBe('on_hold');
    const comments = await listIssueComments(await mf.as('backstube'), mf.id);
    expect(comments.at(-1)?.body).toContain('failed 2 times in a row (limits.attempts)');
    expect(comments.at(-1)?.body).toContain('git fetch');
    expect(listFailures(mf.db, mf.id).find((f) => f.id === row)?.feedback).toBeNull();
    expect(mf.runtime.spawned).toEqual([]);
  });

  test('a successful sync resets the error count of its row', async () => {
    await failedJob();
    const { row, action } = await pendingConflict();
    const remote = mf.remote as string;
    await rename(remote, `${remote}.off`);
    expect(await executeAction(action, mf.deps())).toBe(false);
    await rename(`${remote}.off`, remote);

    expect(await executeAction(action, mf.deps())).toBe(true);

    expect(kvGet(mf.db, `integrate_errors:${row}`)).toBeUndefined();
    expect(listFailures(mf.db, mf.id).find((f) => f.id === row)?.feedback).toBe('integrate-1.json');
  });

  test('a row whose round has begun is skipped', async () => {
    await failedJob();
    updateMergeJob(mf.db, mf.jobId, { status: 'conflict' });
    const row = insertFailure(mf.db, {
      issue_id: mf.id,
      round: 1,
      kind: 'conflict',
      fingerprint: 'sha256:aaa',
      merge_job_id: mf.jobId,
      feedback: 'integrate-1.json',
    });

    await executeAction(
      {
        rule: '3.1',
        kind: 'start_integrate',
        issue: mf.id,
        slot: 'bs-w1',
        plan: {
          workflow: 'direct',
          workflowSource: 'config',
          phase: {
            name: 'integrate',
            role: 'slot',
            skills: [],
            proposal_skills: [],
            fresh_base: false,
          },
          harness: 'fake',
          skills: [],
          choices: [],
        },
        failure: row.id,
      },
      mf.deps(),
    );

    expect(statuses('start_integrate')).toEqual(['started', 'skipped']);
    expect(mf.runtime.spawned).toEqual([]);
  });

  test('a hold from the working directory holds the issue and writes no feedback', async () => {
    await failedJob();
    updateMergeJob(mf.db, mf.jobId, { status: 'conflict' });
    insertFailure(mf.db, {
      issue_id: mf.id,
      round: 1,
      kind: 'conflict',
      fingerprint: 'sha256:aaa',
      merge_job_id: mf.jobId,
    });
    const d = mf.deps({
      workdirs: {
        prepare: async () => ({ hold: { code: 'target_missing', detail: { repo: 'webapp' } } }),
        cleanup: async () => [],
        traces: async () => ({ dirs: new Set(), branches: new Set() }),
      },
    });
    const [action] = forIssue(await plan(d), mf.id);

    await executeAction(action as Action, d);

    expect((await mf.read(mf.id)).state).toBe('on_hold');
    expect(listFailures(mf.db, mf.id)[0]?.feedback).toBeNull();
    expect(kvGet(mf.db, `integrate_head:${mf.id}`)).toBeUndefined();
    expect(mf.runtime.spawned).toEqual([]);
  });

  test('the next review start after integrate names feedback and diff base', async () => {
    await failedJob(['backstube.round:=1']);
    await editIssue(await mf.b.context(), mf.id, { props: ['backstube.phase=review'] });
    insertFailure(mf.db, {
      issue_id: mf.id,
      round: 1,
      kind: 'conflict',
      fingerprint: 'sha256:aaa',
      merge_job_id: mf.jobId,
      feedback: 'integrate-1.json',
    });
    kvSet(mf.db, `integrate_head:${mf.id}`, 'abc1234def567890');
    runRow(mf.id, { phase: 'integrate', status: 'done', handle: 'h-old' });
    const d = mf.deps();
    const [action] = forIssue(await plan(d), mf.id);
    expect(action).toMatchObject({ kind: 'start_phase', slot: 'bs-review' });

    await executeAction(action as Action, d);

    expect(mf.runtime.spawned[0]?.prompt).toContain(
      ', after integrate: feedback `integrate-1.json`, diff since `abc1234`. Skills',
    );
  });
});

describe('fresh base before build (backstube.md §2.6.1)', () => {
  let mf: MergeFixture;

  /** Issue im Workflow `superpowers` auf Phase `build`, im Slot `bs-w1`, ohne Merge-Job. */
  async function building(props: string[] = ['backstube.status=done']): Promise<void> {
    mf = await mergeFixture({
      assignee: 'bs-w1',
      state: 'in_progress',
      phase: 'build',
      props: ['backstube.workflow=superpowers', ...props],
    });
    f = mf;
    mf.db.prepare('DELETE FROM merge_jobs WHERE id = ?').run(mf.jobId);
  }

  /** Der geplante Start der Phase `phase`, als einzige Aktion des Issues. */
  async function startOf(d: EngineDeps, phase = 'build'): Promise<Action> {
    const actions = forIssue(await plan(d), mf.id);
    expect(actions).toMatchObject([
      { rule: '3.1', kind: 'start_phase', plan: { phase: { name: phase } } },
    ]);
    return actions[0] as Action;
  }

  const inWorktree = (file: string) => existsSync(join(mf.worktree, file));
  const lastStart = () =>
    JSON.parse(
      journal()
        .filter((e) => e.action === 'start_phase' && e.status === 'succeeded')
        .at(-1)?.payload_json ?? 'null',
    );

  /** Konflikt beim frischen Stand: `feature.txt` auf beiden Seiten, gebucht von `start_phase`. */
  async function conflicted(d: EngineDeps): Promise<number> {
    await mf.humanCommit('feature.txt', 'human\n');
    expect(await executeAction(await startOf(d), d)).toBe(true);
    const [row] = listFailures(mf.db, mf.id);
    return (row as { id: number }).id;
  }

  test('build after plan merges the target into the issue branch before the session', async () => {
    await building();
    runRow(mf.id, { phase: 'plan', status: 'done', handle: 'h-plan' });
    await mf.humanCommit('other.txt');
    let mergedAtRun: boolean | undefined;
    const d = mf.deps({
      hooks: {
        crashPoint: (_a, point) => {
          if (point === 'run_inserted') mergedAtRun = inWorktree('other.txt');
        },
      },
    });

    expect(await executeAction(await startOf(d), d)).toBe(true);

    expect(mergedAtRun).toBe(true);
    const target = await mf.git(mf.clone, 'rev-parse', 'refs/remotes/origin/main');
    expect(await mf.git(mf.worktree, 'rev-parse', 'HEAD^2')).toBe(target);
    expect(mf.runtime.spawned).toMatchObject([{ phase: 'build', cwd: mf.worktree }]);
    expect(listFailures(mf.db, mf.id)).toEqual([]);
    expect(lastStart()).toMatchObject({ fresh_base: 'merged' });
  });

  test('a restarted build does not merge again', async () => {
    await building(['backstube.status=failed', 'backstube.attempts:=1']);
    const earlier = runRow(mf.id, { phase: 'build', status: 'failed', handle: 'h-build' });
    updateRun(mf.db, earlier.id, { ended_at: T1 });
    await mf.humanCommit('other.txt');
    const d = mf.deps();

    expect(await executeAction(await startOf(d), d)).toBe(true);

    expect(inWorktree('other.txt')).toBe(false);
    expect(mf.runtime.spawned).toMatchObject([{ phase: 'build' }]);
    expect(lastStart()).not.toHaveProperty('fresh_base');
  });

  test('a fresh-base conflict books a failure without job and sets phase integrate', async () => {
    await building();
    const d = mf.deps();
    await mf.humanCommit('feature.txt', 'human\n');
    const before = await mf.git(mf.worktree, 'rev-parse', 'HEAD');

    expect(await executeAction(await startOf(d), d)).toBe(true);

    // `git merge --abort`: kein Merge, keine Konfliktmarker.
    expect(await mf.git(mf.worktree, 'rev-parse', 'HEAD')).toBe(before);
    expect(await mf.git(mf.worktree, 'status', '--porcelain')).toBe('');
    const rows = listFailures(mf.db, mf.id);
    expect(rows).toMatchObject([
      {
        round: 1,
        kind: 'conflict',
        fingerprint: conflictFingerprint(['feature.txt']),
        merge_job_id: null,
        feedback: null,
      },
    ]);
    const row = (rows[0] as { id: number }).id;
    expect(kvGet(mf.db, `integrate_return:${mf.id}`)).toBe('build');
    const issue = await mf.read(mf.id);
    expect(issue.state).toBe('in_progress');
    expect(issue.props?.['backstube.phase']).toBe('integrate');
    expect(issue.props).not.toHaveProperty(['backstube.status']);
    expect(listRuns(mf.db)).toEqual([]);
    expect(mf.runtime.spawned).toEqual([]);
    expect(lastStart()).toEqual({ integrate: row, conflicts: ['feature.txt'] });
    // Regel 3.1 startet die Runde für die anstehende Zeile ohne Job.
    expect(forIssue(await plan(d), mf.id)).toMatchObject([
      {
        rule: '3.1',
        kind: 'start_integrate',
        failure: row,
        plan: { phase: { name: 'integrate' } },
      },
    ]);
  });

  test('after integrate the build starts and integrate_return is gone', async () => {
    await building();
    const d = mf.deps();
    const row = await conflicted(d);
    const [integrate] = forIssue(await plan(d), mf.id);

    expect(await executeAction(integrate as Action, d)).toBe(true);

    expect(mf.runtime.spawned[0]?.prompt).toContain(
      'phase `integrate`, next phase `build`, state after `in_progress`',
    );
    expect(listFailures(mf.db, mf.id)[0]).toMatchObject({ id: row, feedback: 'integrate-1.json' });
    const target = await mf.git(mf.clone, 'rev-parse', 'refs/remotes/origin/main');
    const attachment = await getAttachment(await mf.as('backstube'), mf.id, 'integrate-1.json');
    const feedback = JSON.parse(await readFile((attachment as { path: string }).path, 'utf8'));
    expect(feedback).toMatchObject({
      kind: 'conflict',
      base: target.slice(0, 7),
      files: ['feature.txt'],
    });
    // Die Session löst den Konflikt und führt zurück zu `build`.
    await writeFile(join(mf.worktree, 'feature.txt'), 'resolved\n');
    await mf.git(mf.worktree, 'commit', '-q', '-am', 'resolve');
    for (const r of listRuns(mf.db)) updateRun(mf.db, r.id, { status: 'done', ended_at: T1 });
    await editIssue(await mf.b.context(), mf.id, {
      props: ['backstube.phase=build', 'backstube.status=done'],
    });
    await mf.humanCommit('later.txt');

    expect(await executeAction(await startOf(d), d)).toBe(true);

    // Die Rückkehr merged erneut (`backstube.md §2.6.1`).
    expect(inWorktree('later.txt')).toBe(true);
    expect(kvGet(mf.db, `integrate_return:${mf.id}`)).toBeUndefined();
    expect(mf.runtime.spawned.map((s) => s.phase)).toEqual(['integrate', 'build']);
    expect((await mf.read(mf.id)).props).toMatchObject({
      'backstube.phase': 'build',
      'backstube.status': 'running',
      'backstube.round': 1,
    });
  });

  test('an integrate restart with integrate_return leads back to that phase in state in_progress', async () => {
    await building(['backstube.status=failed', 'backstube.attempts:=1', 'backstube.round:=1']);
    await editIssue(await mf.b.context(), mf.id, { props: ['backstube.phase=integrate'] });
    insertFailure(mf.db, {
      issue_id: mf.id,
      round: 1,
      kind: 'conflict',
      fingerprint: 'sha256:aaa',
      feedback: 'integrate-1.json',
    });
    const earlier = runRow(mf.id, { phase: 'integrate', status: 'failed', handle: 'h-old' });
    updateRun(mf.db, earlier.id, { ended_at: T1 });
    kvSet(mf.db, `integrate_return:${mf.id}`, 'build');
    const d = mf.deps();

    expect(await executeAction(await startOf(d, 'integrate'), d)).toBe(true);

    expect(mf.runtime.spawned[0]?.prompt).toContain(
      'phase `integrate`, next phase `build`, state after `in_progress`',
    );
    expect((await mf.read(mf.id)).props).toMatchObject({ 'backstube.status': 'running' });
    expect(kvGet(mf.db, `integrate_return:${mf.id}`)).toBe('build');
  });

  test('a conflict booked before a crash is not booked twice', async () => {
    await building();
    const d = mf.deps();
    const row = await conflicted(d);
    // Der Abbruch zwischen der Zeile und dem Batch: Das Issue steht noch auf `build`.
    await editIssue(await mf.b.context(), mf.id, {
      props: ['backstube.phase=build', 'backstube.status=done'],
    });
    kvDelete(mf.db, `integrate_return:${mf.id}`);

    expect(await executeAction(await startOf(d), d)).toBe(true);

    expect(listFailures(mf.db, mf.id).map((r) => r.id)).toEqual([row]);
    expect(kvGet(mf.db, `integrate_return:${mf.id}`)).toBe('build');
    expect((await mf.read(mf.id)).props?.['backstube.phase']).toBe('integrate');
  });

  test('a failed fetch holds nothing: the build merges the last fetched state and starts', async () => {
    await building();
    // Gepusht, also im Remote-Tracking-Ref; danach ein Commit nur im lokalen `main` des Menschen.
    await mf.humanCommit('other.txt');
    await writeFile(join(mf.clone, 'local.txt'), 'local\n');
    await mf.git(mf.clone, 'add', 'local.txt');
    await mf.git(mf.clone, 'commit', '-q', '-m', 'local only');
    const remote = mf.remote as string;
    await rename(remote, `${remote}.off`);
    const d = mf.deps();

    expect(await executeAction(await startOf(d), d)).toBe(true);

    expect(inWorktree('other.txt')).toBe(true);
    expect(inWorktree('local.txt')).toBe(false);
    expect(mf.runtime.spawned).toMatchObject([{ phase: 'build' }]);
    expect(listFailures(mf.db, mf.id)).toEqual([]);
    expect(lastStart()).toMatchObject({ fresh_base: 'merged' });
    expect(lastStart().fetch_failed).toContain('git fetch');
  });

  test('unexpected merge errors in a row: counted per issue, on_hold at limits.attempts with the first line', async () => {
    mf = await mergeFixture({
      assignee: 'bs-w1',
      state: 'in_progress',
      phase: 'build',
      props: ['backstube.workflow=superpowers', 'backstube.status=done'],
      limits: { attempts: 2 },
    });
    f = mf;
    mf.db.prepare('DELETE FROM merge_jobs WHERE id = ?').run(mf.jobId);
    await mf.humanCommit('other.txt');
    // Ein Hook, der den Merge-Commit verweigert: `git merge` endet mit 1, ohne Konfliktdateien.
    const hook = join(mf.clone, '.git', 'hooks', 'pre-merge-commit');
    await mkdir(join(mf.clone, '.git', 'hooks'), { recursive: true });
    await writeFile(hook, '#!/bin/sh\necho "hook says no" >&2\nexit 1\n', { mode: 0o755 });
    const d = mf.deps();
    const action = await startOf(d);
    const before = await mf.git(mf.worktree, 'rev-parse', 'HEAD');

    expect(await executeAction(action, d)).toBe(false);

    expect(kvGet(mf.db, `fresh_base_errors:${mf.id}`)).toBe('1');
    expect((await mf.read(mf.id)).state).toBe('in_progress');
    expect(await mf.git(mf.worktree, 'status', '--porcelain')).toBe('');
    expect(listRuns(mf.db)).toEqual([]);

    expect(await executeAction(action, d)).toBe(true);

    expect(kvGet(mf.db, `fresh_base_errors:${mf.id}`)).toBeUndefined();
    expect(await mf.git(mf.worktree, 'rev-parse', 'HEAD')).toBe(before);
    expect((await mf.read(mf.id)).state).toBe('on_hold');
    const comments = await listIssueComments(await mf.as('backstube'), mf.id);
    expect(comments.at(-1)?.body).toContain(
      "Merging the target branch before phase 'build' failed 2 times in a row (limits.attempts)",
    );
    // Locale-unabhängig: Die Tests laufen unter `BACKE_LANG=de`, der Kommentar bleibt englisch.
    expect(comments.at(-1)?.body).toMatch(
      new RegExp(`: Merging \\S+ into backstube/${mf.id} failed: git merge failed without`),
    );
    expect(comments.at(-1)?.body).not.toContain('ließ sich nicht');
    expect(listFailures(mf.db, mf.id)).toEqual([]);
    expect(mf.runtime.spawned).toEqual([]);
  });

  test('a successful merge resets the error count of the fresh base', async () => {
    await building();
    await mf.humanCommit('other.txt');
    const hook = join(mf.clone, '.git', 'hooks', 'pre-merge-commit');
    await mkdir(join(mf.clone, '.git', 'hooks'), { recursive: true });
    await writeFile(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const d = mf.deps();
    const action = await startOf(d);
    expect(await executeAction(action, d)).toBe(false);
    await rename(hook, `${hook}.off`);

    expect(await executeAction(action, d)).toBe(true);

    expect(kvGet(mf.db, `fresh_base_errors:${mf.id}`)).toBeUndefined();
    expect(inWorktree('other.txt')).toBe(true);
    expect(mf.runtime.spawned).toMatchObject([{ phase: 'build' }]);
  });

  test('files the merge would overwrite: on_hold naming them, nothing merged, no session', async () => {
    await building();
    await mf.humanCommit('new.txt', 'main\n');
    await writeFile(join(mf.worktree, 'new.txt'), 'plan leftover\n');
    const before = await mf.git(mf.worktree, 'rev-parse', 'HEAD');
    const d = mf.deps();

    expect(await executeAction(await startOf(d), d)).toBe(true);

    expect(await mf.git(mf.worktree, 'rev-parse', 'HEAD')).toBe(before);
    expect((await mf.read(mf.id)).state).toBe('on_hold');
    const comments = await listIssueComments(await mf.as('backstube'), mf.id);
    expect(comments.at(-1)?.body).toContain('would overwrite files in its worktree: new.txt');
    expect(listFailures(mf.db, mf.id)).toEqual([]);
    expect(mf.runtime.spawned).toEqual([]);
  });

  test('a workflow outside a worktree does not merge', async () => {
    mf = await mergeFixture({
      assignee: 'bs-w1',
      state: 'in_progress',
      phase: 'build',
      props: ['backstube.workflow=reading', 'backstube.status=done'],
      config: {
        workflows: {
          reading: {
            repo: 'required',
            cwd: 'repo',
            phases: [{ name: 'build', fresh_base: true, state_after: 'done' }],
          },
        },
      },
    });
    f = mf;
    const d = mf.deps();
    expect(await executeAction(await startOf(d), d)).toBe(true);
    expect(lastStart()).not.toHaveProperty('fresh_base');
    expect(mf.runtime.spawned).toMatchObject([{ phase: 'build', cwd: mf.clone }]);
  });
});

describe('close (backstube.md §2.5.5)', () => {
  const SHA = 'abc1234def';

  /** Ein aufgeteiltes Issue auf Phase `close` mit zwei erledigten Teilen; der erste trägt seinen Merge-Commit. */
  async function splitParent(props: string[] = []): Promise<{ id: string; parts: string[] }> {
    await addCodeRepo(f, 'webapp');
    const owner = await f.b.context();
    const id = await f.issue({
      title: 'Parent',
      state: 'todo',
      repos: ['webapp'],
      props: [
        ...(props.length === 0 ? ['backstube.workflow=superpowers'] : props),
        'backstube.phase=close',
        'backstube.status=done',
      ],
    });
    const merged = await f.issue({ title: 'Part one', parent: id, repos: [`webapp@${SHA}`] });
    const bare = await f.issue({ title: 'Part two', parent: id });
    for (const part of [merged, bare]) await moveIssue(owner, part, { to: 'done', force: true });
    await syncNow(owner, noSpawn);
    await syncNow(await f.as('backstube'), noSpawn);
    f.order('issue', id);
    return { id, parts: [merged, bare] };
  }

  const closeAction = (id: string): Action => ({ rule: '2.6', kind: 'close_issue', issue: id });

  test('close_issue claims as backstube, comments every part with its merge commit and moves to done', async () => {
    const { id, parts } = await splitParent();
    const d = deps();
    const actions = await plan(d);
    expect(forIssue(actions, id)).toMatchObject([{ rule: '2.6', kind: 'close_issue' }]);

    await runAll(forIssue(actions, id), d);

    const issue = await seen('backstube', id);
    expect(issue).toMatchObject({ state: 'done', assignee: 'backstube' });
    expect(issue.props).not.toHaveProperty(['backstube.phase']);
    expect(issue.props).not.toHaveProperty(['backstube.status']);
    const comments = await listIssueComments(await f.as('backstube'), id);
    expect(comments.at(-1)?.body.trimEnd()).toBe(
      closeComment(
        [
          { id: parts[0] as string, title: 'Part one', repo: 'webapp', sha: SHA },
          { id: parts[1] as string, title: 'Part two' },
        ].sort((x, y) => x.id.localeCompare(y.id)),
      ),
    );
    expect(comments.at(-1)?.body).toContain(`- ${parts[0]} Part one: merge commit webapp@${SHA}`);
    expect(comments.at(-1)?.body).toContain(`- ${parts[1]} Part two: no merge commit recorded`);
    expect(f.runtime.spawned).toEqual([]);
    expect(statuses('close_issue')).toEqual(['started', 'succeeded']);
  });

  test('close_issue finds the merge commit in the repos entry of backstube.repo, not the first one', async () => {
    await addCodeRepo(f, 'webapp');
    await addCodeRepo(f, 'docs');
    const owner = await f.b.context();
    const id = await f.issue({
      title: 'Parent',
      state: 'todo',
      props: ['backstube.workflow=superpowers', 'backstube.phase=close', 'backstube.status=done'],
    });
    const part = await f.issue({
      title: 'Part',
      parent: id,
      repos: ['docs', `webapp@${SHA}`],
      props: ['backstube.repo=webapp'],
    });
    await moveIssue(owner, part, { to: 'done', force: true });
    await syncNow(owner, noSpawn);
    await syncNow(await f.as('backstube'), noSpawn);
    f.order('issue', id);
    const d = deps();

    await runAll(forIssue(await plan(d), id), d);

    const comments = await listIssueComments(await f.as('backstube'), id);
    expect(comments.at(-1)?.body).toContain(`- ${part} Part: merge commit webapp@${SHA}`);
  });

  test('close_issue in strict mode moves via review', async () => {
    const { id } = await splitParent();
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
    await syncNow(await f.as('backstube'), noSpawn);
    const d = deps();

    await runAll(forIssue(await plan(d), id), d);

    expect((await seen('backstube', id)).state).toBe('done');
    expect(statuses('close_issue')).toEqual(['started', 'succeeded']);
  });

  test('close_issue after a crash between claim and batch is resumed and writes once', async () => {
    const { id } = await splitParent();
    const claimed = deps();
    await claimIssue(await f.as('backstube'), id, noSpawn, { sync: 'always' });
    await syncNow(await f.as('backstube'), noSpawn);
    const actions = forIssue(await plan(claimed), id);
    expect(actions).toMatchObject([{ kind: 'close_issue' }]);

    await runAll(actions, claimed);

    expect((await seen('backstube', id)).state).toBe('done');
  });

  /** Der strikte Modus für die Backstube: `workflow.strict` in der Config des Backlogs. */
  async function makeStrict(): Promise<void> {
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
    await syncNow(await f.as('backstube'), noSpawn);
  }

  /**
   * `deps`, bei denen der Mensch das Issue genau zwischen Claim und Abschluss-Batch (dem dritten
   * Kontext der Rolle `backstube`: Prüfung, Claim, Batch) auf `on_hold` oder `blocked` setzt.
   */
  function pausedDuringBatch(id: string, to: 'on_hold' | 'blocked', blocker?: string): EngineDeps {
    const d = deps();
    let calls = 0;
    return {
      ...d,
      as: async (role: string) => {
        if (role === 'backstube' && ++calls === 3) {
          const owner = await f.b.context();
          await syncNow(owner, noSpawn);
          await moveIssue(
            owner,
            id,
            to === 'blocked' ? { to, blockedBy: [blocker as string] } : { to },
          );
          await syncNow(owner, noSpawn);
          // Ein Sync der Backstube zwischen Claim und Batch bringt den Hold in ihre Arbeitskopie.
          await syncNow(await d.as(role), noSpawn);
        }
        return d.as(role);
      },
    };
  }

  describe.each([
    ['non-strict', false],
    ['strict', true],
  ])('close_issue with a human pause between claim and batch (%s)', (_name, strict) => {
    test.each(['on_hold', 'blocked'] as const)(
      'a settled parent put on %s stays there, is not closed, and resume lets the next tick close it',
      async (to) => {
        const { id } = await splitParent();
        if (strict) await makeStrict();
        const blocker = await f.issue({ title: 'Blocker', state: 'todo' });
        const owner = await f.b.context();
        await syncNow(owner, noSpawn);
        await syncNow(await f.as('backstube'), noSpawn);

        await runAll(
          [closeAction(id)],
          pausedDuringBatch(id, to, to === 'blocked' ? blocker : undefined),
        );

        const paused = await seen('backstube', id);
        expect(paused).toMatchObject({ state: to, assignee: 'backstube' });
        if (to === 'blocked') expect(paused.blocked_by).toEqual([blocker]);
        expect(backstubeView(paused)).toMatchObject({ phase: 'close', status: 'done' });
        expect(statuses('close_issue')).toEqual(['started', 'skipped']);

        // Nach `resume` steht das Issue wieder als eigener Claim da; Regel 2.6 schließt es ab.
        if (to === 'blocked') {
          for (const step of ['in_progress', 'review', 'done'] as const) {
            await moveIssue(owner, blocker, { to: step });
          }
        }
        await syncNow(owner, noSpawn);
        await resumeIssue(owner, id);
        await syncNow(owner, noSpawn);
        await syncNow(await f.as('backstube'), noSpawn);
        const d = deps();
        const actions = forIssue(await plan(d), id);
        expect(actions).toMatchObject([{ rule: '2.6', kind: 'close_issue' }]);
        await runAll(actions, d);
        expect((await seen('backstube', id)).state).toBe('done');
      },
    );
  });

  test('close_issue on a changed issue is overtaken', async () => {
    const { id } = await splitParent();
    await runAll(
      [{ ...closeAction(id), expect: { state: 'in_progress', attempts: 0, round: 0 } }],
      deps(),
    );
    expect((await seen('backstube', id)).state).toBe('todo');
    expect(statuses('close_issue')).toEqual(['started', 'failed']);
  });

  /** Der Plan der Phase `close` in einem Workflow ohne Repo, damit der Start kein Arbeitsverzeichnis braucht. */
  async function closeClaim(id: string): Promise<{ action: Action; d: EngineDeps }> {
    const workflows = new Map(f.deps().workflows);
    workflows.set('flat', {
      repo: 'none',
      cwd: 'scratch',
      choices: {},
      phases: [
        { name: 'spec', role: 'slot', skills: [], proposal_skills: [], fresh_base: false },
        { name: 'merge', role: 'backstube', skills: [], proposal_skills: [], fresh_base: false },
      ],
    });
    const d = deps({ workflows });
    const plan = resolveStart(await seen('backstube', id), undefined, d.cfg, d.workflows);
    if (!('phase' in plan)) throw new Error('no plan');
    return { action: { rule: '2.6', kind: 'claim_close', issue: id, slot: 'bs-w1', plan }, d };
  }

  test('claim_close claims as the slot and starts phase close', async () => {
    const { id } = await splitParent(['backstube.workflow=flat']);
    const { action, d } = await closeClaim(id);

    await runAll(
      [{ ...action, expect: { state: 'todo', status: 'done', attempts: 0, round: 0 } }],
      d,
    );

    const issue = await seen('backstube', id);
    expect(issue).toMatchObject({ state: 'in_progress', assignee: 'bs-w1' });
    expect(backstubeView(issue)).toMatchObject({ phase: 'close', status: 'running' });
    expect(f.runtime.spawned.map((x) => [x.slot, x.issue, x.phase])).toEqual([
      ['bs-w1', id, 'close'],
    ]);
    expect(listRuns(f.db).map((r) => [r.issue_id, r.phase, r.slot])).toEqual([
      [id, 'close', 'bs-w1'],
    ]);
    expect(statuses('claim_close')).toEqual(['started', 'succeeded']);
  });

  describe('a part outside the scope of the order', () => {
    /**
     * Ein aufgeteiltes Issue im Projekt `p1` mit zwei erledigten Teilen, beauftragt über `p1`; ein
     * dritter Teil steht im Projekt `p2` (vom Menschen verschoben) in `state` und fehlt so im Snapshot.
     */
    async function outside(
      state: 'todo' | 'cancelled' | 'done',
      props: string[] = ['backstube.workflow=superpowers'],
    ): Promise<{ id: string; part: string }> {
      await addCodeRepo(f, 'webapp');
      const owner = await f.b.context();
      await createProject(owner, { path: 'p1' });
      await createProject(owner, { path: 'p2' });
      const id = await f.issue({
        title: 'Parent',
        state: 'todo',
        projects: ['p1'],
        repos: ['webapp'],
        props: [...props, 'backstube.phase=close', 'backstube.status=done'],
      });
      for (const title of ['Part one', 'Part two']) {
        const done = await f.issue({ title, parent: id, projects: ['p1'] });
        await moveIssue(owner, done, { to: 'done', force: true });
      }
      const part = await f.issue({ title: 'Moved', parent: id, projects: ['p2'], state: 'todo' });
      if (state !== 'todo') await moveIssue(owner, part, { to: state, force: true });
      await syncNow(owner, noSpawn);
      await syncNow(await f.as('backstube'), noSpawn);
      f.order('project', 'p1');
      return { id, part };
    }

    test.each([
      ['without', undefined],
      ['with', ['backstube.proposal=docs/proposals/x.md']],
    ])(
      'an open part outside the scope, %s proposal: nothing planned, the issue waits',
      async (_, props) => {
        const { id } = await outside('todo', props);
        expect(forIssue(await plan(deps()), id)).toEqual([]);

        const issue = await seen('backstube', id);
        expect(issue.state).toBe('todo');
        expect(issue.assignee).toBeUndefined();
        expect(backstubeView(issue)).toMatchObject({ phase: 'close', status: 'done' });
      },
    );

    test('an own claim left behind with an open part is released, then closed once the part is done', async () => {
      const { id, part } = await outside('todo');
      await claimIssue(await f.as('backstube'), id, noSpawn, { sync: 'always' });
      await syncNow(await f.as('backstube'), noSpawn);
      const d = deps();
      const actions = forIssue(await plan(d), id);
      expect(actions).toMatchObject([{ rule: '2.6', kind: 'close_issue' }]);

      await runAll(actions, d);

      const waiting = await seen('backstube', id);
      expect(waiting.state).toBe('todo');
      expect(waiting.assignee).toBeUndefined();
      expect(backstubeView(waiting)).toMatchObject({ phase: 'close', status: 'done' });
      expect(statuses('close_issue')).toEqual(['started', 'skipped']);
      expect(forIssue(await plan(deps()), id)).toEqual([]);

      const owner = await f.b.context();
      await moveIssue(owner, part, { to: 'done', force: true });
      await syncNow(owner, noSpawn);
      await syncNow(await f.as('backstube'), noSpawn);
      const d2 = deps();
      await runAll(forIssue(await plan(d2), id), d2);
      expect((await seen('backstube', id)).state).toBe('done');
    });

    test('an own claim left behind with an open part is released in strict mode too', async () => {
      const { id } = await outside('todo');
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
      await claimIssue(await f.as('backstube'), id, noSpawn, { sync: 'always' });
      await syncNow(await f.as('backstube'), noSpawn);
      const d = deps();

      await runAll(forIssue(await plan(d), id), d);

      const waiting = await seen('backstube', id);
      expect(waiting.state).toBe('todo');
      expect(waiting.assignee).toBeUndefined();
      expect(backstubeView(waiting)).toMatchObject({ phase: 'close', status: 'done' });
    });

    test('a cancelled part outside the scope holds the issue naming it', async () => {
      const { id, part } = await outside('cancelled');
      const d = deps();
      const actions = forIssue(await plan(d), id);
      expect(actions).toMatchObject([{ rule: '2.6', kind: 'hold' }]);

      await runAll(actions, d);

      const issue = await seen('backstube', id);
      expect(issue.state).toBe('on_hold');
      expect(issue.assignee).toBeUndefined();
      const comments = await listIssueComments(await f.as('backstube'), id);
      expect(comments.at(-1)?.body.trimEnd()).toBe(closePartStoppedText(part, 'cancelled'));
    });

    /**
     * `deps`, die genau beim Claim als `backstube` (dem zweiten Kontext dieser Rolle) vorher einen
     * Teil in `state` anlegen: Er entsteht nach der Prüfung vor dem Claim, aber vor dem Batch.
     */
    function partDuringClaim(id: string, state: 'todo' | 'cancelled'): EngineDeps {
      const d = deps();
      let calls = 0;
      return {
        ...d,
        as: async (role: string) => {
          if (role === 'backstube' && ++calls === 2) {
            const owner = await f.b.context();
            const late = await f.issue({ title: 'Late', parent: id, projects: ['p2'] });
            if (state === 'cancelled') await moveIssue(owner, late, { to: 'cancelled' });
            await syncNow(owner, noSpawn);
          }
          return d.as(role);
        },
      };
    }

    test('close_issue returns its claim when a part opens between the check and the batch', async () => {
      const { id } = await outside('done');

      await runAll([closeAction(id)], partDuringClaim(id, 'todo'));

      const issue = await seen('backstube', id);
      expect(issue.state).toBe('todo');
      expect(issue.assignee).toBeUndefined();
      expect(backstubeView(issue)).toMatchObject({ phase: 'close', status: 'done' });
      expect(statuses('close_issue')).toEqual(['started', 'skipped']);
    });

    test('close_issue holds when a part is cancelled between the check and the batch', async () => {
      const { id } = await outside('done');

      await runAll([closeAction(id)], partDuringClaim(id, 'cancelled'));

      // Geclaimt hat sie schon: Erst der Batch sah den Teil.
      const issue = await seen('backstube', id);
      expect(issue).toMatchObject({ state: 'on_hold', assignee: 'backstube' });
      const comments = await listIssueComments(await f.as('backstube'), id);
      expect(comments.at(-1)?.body).toContain('is cancelled; the issue is not closed silently');
      expect(statuses('close_issue')).toEqual(['started', 'succeeded']);
    });

    test('claim_close with an open part outside the scope skips and claims nothing', async () => {
      const { id } = await outside('todo', ['backstube.workflow=flat']);
      const { action, d } = await closeClaim(id);

      await runAll([action], d);

      const issue = await seen('backstube', id);
      expect(issue.state).toBe('todo');
      expect(issue.assignee).toBeUndefined();
      expect(f.runtime.spawned).toEqual([]);
      expect(listRuns(f.db)).toEqual([]);
      expect(statuses('claim_close')).toEqual(['started', 'skipped']);
    });

    test('claim_close with a cancelled part outside the scope holds the issue naming it', async () => {
      const { id, part } = await outside('cancelled', ['backstube.workflow=flat']);
      const { action, d } = await closeClaim(id);

      await runAll([action], d);

      const issue = await seen('backstube', id);
      expect(issue.state).toBe('on_hold');
      expect(issue.assignee).toBeUndefined();
      expect(f.runtime.spawned).toEqual([]);
      const comments = await listIssueComments(await f.as('backstube'), id);
      expect(comments.at(-1)?.body.trimEnd()).toBe(closePartStoppedText(part, 'cancelled'));
    });
  });

  test('claim_close on an issue somebody else took is skipped', async () => {
    const { id } = await splitParent(['backstube.workflow=flat']);
    const { action, d } = await closeClaim(id);
    const owner = await f.b.context();
    await claimIssue(owner, id, noSpawn, { sync: 'always' });
    await syncNow(await f.as('backstube'), noSpawn);

    await runAll([action], d);

    expect(f.runtime.spawned).toEqual([]);
    expect(listRuns(f.db)).toEqual([]);
    expect(statuses('claim_close')).toEqual(['started', 'skipped']);
  });
});

describe('resume', () => {
  async function blockedOnDone(props: string[]): Promise<string> {
    const owner = await f.b.context();
    const blocker = await f.issue({ title: 'decision' });
    const id = await heldIssue(props);
    await moveIssue(owner, id, { to: 'blocked', blockedBy: [blocker] });
    await moveIssue(owner, blocker, { to: 'done', force: true });
    await syncNow(owner, noSpawn);
    return id;
  }

  test('without reset only resumes', async () => {
    const id = await blockedOnDone(['backstube.attempts:=2']);
    await syncNow(await f.as('backstube'), noSpawn);

    await executeAction(
      {
        rule: '2.5',
        kind: 'resume',
        issue: id,
        resetAttempts: false,
        resetRound: false,
        clearWaiting: false,
      },
      deps(),
    );

    const issue = await seen('backstube', id);
    expect(issue.state).toBe('in_progress');
    expect(backstubeView(issue).attempts).toBe(2);
  });

  test('with reset resumes and zeroes attempts and round in one batch', async () => {
    const id = await blockedOnDone(['backstube.attempts:=2', 'backstube.round:=3']);
    await syncNow(await f.as('backstube'), noSpawn);

    await executeAction(
      {
        rule: '2.5',
        kind: 'resume',
        issue: id,
        resetAttempts: true,
        resetRound: true,
        clearWaiting: false,
      },
      deps(),
    );

    const issue = await seen('backstube', id);
    expect(issue.state).toBe('in_progress');
    expect(issue.props).toMatchObject({ 'backstube.attempts': 0, 'backstube.round': 0 });
  });

  test('with hold the answered escalation puts the issue on hold with reset counters', async () => {
    const id = await blockedOnDone(['backstube.attempts:=2', 'backstube.status=failed']);
    await syncNow(await f.as('backstube'), noSpawn);

    await executeAction(
      {
        rule: '2.5',
        kind: 'resume',
        issue: id,
        resetAttempts: true,
        resetRound: false,
        clearWaiting: false,
        hold: 'bck-0000x',
      },
      deps(),
    );

    const issue = await seen('backstube', id);
    expect(issue.state).toBe('on_hold');
    expect(issue.blocked_by ?? []).toEqual([]);
    expect(issue.props).toMatchObject({ 'backstube.attempts': 0 });
    const comments = await listIssueComments(await f.as('backstube'), id);
    expect(comments.find((c) => c.to === 'on_hold')?.body.trim()).toBe(
      escalationHeldText('bck-0000x'),
    );
  });
});

describe('resume after waiting', () => {
  test('resume with clearWaiting removes backstube.status in the resume batch', async () => {
    const owner = await f.b.context();
    const blocker = await f.issue({ title: 'decision' });
    const id = await heldIssue(['backstube.status=waiting', 'backstube.phase=build']);
    await moveIssue(owner, id, { to: 'blocked', blockedBy: [blocker] });
    await moveIssue(owner, blocker, { to: 'done', force: true });
    await syncNow(owner, noSpawn);
    await syncNow(await f.as('backstube'), noSpawn);

    await executeAction(
      {
        rule: '2.5',
        kind: 'resume',
        issue: id,
        resetAttempts: true,
        resetRound: false,
        clearWaiting: true,
      },
      deps(),
    );

    const issue = await seen('backstube', id);
    expect(issue.state).toBe('in_progress');
    expect(backstubeView(issue).status).toBeUndefined();
    expect(issue.props).toMatchObject({ 'backstube.phase': 'build' });
  });

  test('close_run with failWaiting writes status failed and attempts', async () => {
    const id = await heldIssue(['backstube.status=waiting', 'backstube.phase=build']);
    await syncNow(await f.as('backstube'), noSpawn);
    const r = runRow(id, { handle: 'gone' });

    await executeAction(
      {
        rule: '2.2',
        kind: 'close_run',
        issue: id,
        run: r.id,
        runStatus: 'failed',
        attempts: 1,
        failWaiting: true,
      },
      deps(),
    );

    expect(runOf(r.id)).toMatchObject({ status: 'failed' });
    const view = backstubeView(await seen('backstube', id));
    expect(view.status).toBe('failed');
    expect(view.attempts).toBe(1);
  });
});

describe('park (rueckfragen.md §2.5)', () => {
  /** Zwei Stunden nach `T1`: das Ende des Live-Fensters bei `live_wait_min` 120. */
  const WINDOW_END = '2026-06-01T12:00:00.000Z';

  /** Ein Arbeits-Issue auf `blocked` mit `backstube.status: asking`, im Sprint `s1` beauftragt. */
  async function askingIssue(): Promise<string> {
    const owner = await f.b.context();
    await createSprint(owner, { slug: 's1' });
    const question = await f.issue({ title: 'question' });
    const id = await f.issue({
      title: 'asking',
      state: 'in_progress',
      assignee: 'bs-w1',
      sprints: ['s1'],
      props: [TASK, 'backstube.phase=run', 'backstube.status=running'],
    });
    await moveIssue(owner, id, { to: 'blocked', blockedBy: [question] });
    await editIssue(owner, id, { props: ['backstube.status=asking'] });
    await syncNow(owner, noSpawn);
    return id;
  }

  const spawn = (issue: string) =>
    f.runtime.spawn({
      run: 'x',
      issue,
      phase: 'run',
      slot: 'bs-w1',
      harness: 'fake',
      prompt: '',
      cwd: '/x',
      mode: 'scratch',
      addDirs: [],
      env: {},
      mcpServers: [],
      allow: [],
    });

  test('the window ends: the live session is parked, the issue waits, the slot is free', async () => {
    const id = await askingIssue();
    const next = await f.issue({ title: 'next', state: 'todo', sprints: ['s1'], props: [TASK] });
    f.order('sprint', 's1');
    const handle = await spawn(id);
    const r = runRow(id, { handle, asking_since: T1 });
    const d = deps({ now: () => new Date(WINDOW_END) });

    const actions = await plan(d);
    expect(forIssue(actions, id)).toMatchObject([
      { rule: '2.7', kind: 'park', run: r.id, handle, reason: 'window' },
    ]);
    await runAll(actions, d);

    expect(statuses('park')).toEqual(['started', 'succeeded']);
    expect(f.runtime.parked).toEqual([handle]);
    expect(f.runtime.killed).toEqual([]);
    expect(runOf(r.id)).toMatchObject({
      status: 'parked',
      ended_at: WINDOW_END,
      asking_since: null,
    });
    // Ein geparkter Run läuft nie wieder; die Fortsetzung ist ein neuer Run mit eigener Frist.
    expect(kvGet(f.db, `asked_ms:${r.id}`)).toBeUndefined();
    const work = await seen('backstube', id);
    expect(work.state).toBe('blocked');
    expect(backstubeView(work).status).toBe('waiting');

    const after = await plan(d);
    expect(after).toContainEqual(expect.objectContaining({ kind: 'claim', slot: 'bs-w1' }));
    await runAll(after, d);
    expect((await seen('bs-w1', next)).assignee).toBe('bs-w1');
  });

  test('without a handle nothing is signalled and the run is parked', async () => {
    const id = await askingIssue();
    await syncNow(await f.as('backstube'), noSpawn);
    const r = runRow(id, { handle: 'gone', asking_since: T1 });
    const d = deps({ now: () => new Date('2026-06-01T10:10:00.000Z') });

    await executeAction({ rule: '2.8', kind: 'park', issue: id, run: r.id, reason: 'lost' }, d);

    expect(f.runtime.parked).toEqual([]);
    expect(runOf(r.id)).toMatchObject({ status: 'parked', asking_since: null });
    expect(kvGet(f.db, `asked_ms:${r.id}`)).toBeUndefined();
    expect(backstubeView(await seen('backstube', id)).status).toBe('waiting');
  });

  test('the issue changed between plan and execute: the run is parked, the issue keeps asking', async () => {
    const id = await askingIssue();
    const handle = await spawn(id);
    const r = runRow(id, { handle, asking_since: T1 });
    const d = deps({ now: () => new Date(WINDOW_END) });
    const [park] = forIssue(await plan(d), id);
    expect(park).toMatchObject({ kind: 'park', expect: { state: 'blocked', status: 'asking' } });
    await moveIssue(await f.b.context(), id, { to: 'on_hold' });
    await syncNow(await f.b.context(), noSpawn);
    await syncNow(await f.as('backstube'), noSpawn);

    await executeAction(park as Action, d);

    const failed = journal().find((e) => e.action === 'park' && e.status === 'failed');
    expect(JSON.parse(failed?.payload_json ?? '')).toMatchObject({ error: { code: 'conflict' } });
    expect(f.runtime.parked).toEqual([handle]);
    expect(runOf(r.id)).toMatchObject({ status: 'parked', asking_since: null });
    const work = await seen('backstube', id);
    expect(work.state).toBe('on_hold');
    expect(backstubeView(work).status).toBe('asking');
  });
});

describe('answer and resume (rueckfragen.md §2.4, §2.5)', () => {
  /** Fünf Minuten nach `T1`, dem Eingang der Rückfrage. */
  const T_ANSWER = '2026-06-01T10:05:00.000Z';
  /** Zwei Stunden nach `T1`: das Ende des Live-Fensters bei `live_wait_min` 120. */
  const WINDOW_END = '2026-06-01T12:00:00.000Z';
  const QUESTION = 'Which storage?';
  const PREFIX = 'Backstube resume. Your questions were answered while the session was parked: ';
  const SUFFIX = ' Continue the phase where you stopped. Do not ask these questions again.';

  type Case = {
    name: string;
    multi?: boolean;
    triage?: boolean;
    answer(q: string): Promise<unknown>;
    content: Record<string, string | string[]>;
    line: string;
  };
  const human = () => f.b.context();
  const decide = (q: string, input: Parameters<typeof decideIssue>[2], role?: string) =>
    (async () => {
      const ctx = role === undefined ? await human() : await f.as(role);
      await decideIssue(ctx, q, input);
      await syncNow(ctx, noSpawn);
    })();
  // Dieselbe Tabelle wie `acceptContent` und `resumePrompt` in `ask.test.ts`, hier durch den Executor.
  const cases: Case[] = [
    {
      name: 'option',
      answer: (q) => decide(q, { choice: ['b'] }),
      content: { question_1: 'Postgres' },
      line: '"Postgres" (by human)',
    },
    {
      name: 'option with a note',
      answer: (q) => decide(q, { choice: ['a'], reason: 'Fits the CLI.' }),
      content: { question_1: 'SQLite', question_1_custom: 'Fits the CLI.' },
      line: '"SQLite" (by human), note: "Fits the CLI."',
    },
    {
      name: 'own answer',
      answer: (q) => decide(q, { own: 'Both, behind an interface' }),
      content: { question_1_custom: 'Both, behind an interface' },
      line: '"Both, behind an interface" (by human)',
    },
    {
      name: 'multiple choice',
      multi: true,
      answer: (q) => decide(q, { choice: ['b', 'a'] }),
      content: { question_1: ['SQLite', 'Postgres'] },
      line: '"SQLite, Postgres" (by human)',
    },
    {
      name: 'rejected',
      answer: async (q) => {
        await moveIssue(await human(), q, { to: 'rejected', reason: 'Not mine to decide.' });
        await syncNow(await human(), noSpawn);
      },
      content: { question_1_custom: 'Not answered: Not mine to decide.' },
      line: 'not answered: "Not mine to decide."',
    },
    {
      name: 'cancelled',
      answer: async (q) => {
        await moveIssue(await human(), q, { to: 'cancelled', reason: 'Moot now.' });
        await syncNow(await human(), noSpawn);
      },
      content: { question_1_custom: 'Withdrawn: Moot now.' },
      line: 'withdrawn: "Moot now."',
    },
    {
      name: 'option by triage',
      triage: true,
      answer: (q) => decide(q, { choice: ['b'] }, 'bs-triage'),
      content: { question_1: 'Postgres' },
      line: '"Postgres" (by triage)',
    },
  ];

  const cfgOf = (c: { triage?: boolean }) =>
    c.triage === true ? { cfg: { ...f.cfg, triage: 'bs-triage' } } : {};
  const at = (iso: string, over: Partial<EngineDeps> = {}) =>
    deps({ now: () => new Date(iso), ...over });

  /**
   * Startet die Phase eines Issues in `bs-w1` (Workflow `task`, `attempts` 1); die Session fragt
   * einmal, die Frage steht im Backlog, die Rückfrage ist offen.
   */
  async function asked(o: { multi?: boolean; triage?: boolean; session?: boolean } = {}) {
    const d = deps(cfgOf(o));
    const id = await heldIssue();
    await runAll(forIssue(await plan(d), id), d);
    await editIssue(await human(), id, { props: ['backstube.attempts:=1'] });
    await syncNow(await human(), noSpawn);
    const run = listRuns(f.db, { issues: [id] })[0] as RunRow;
    const handle = run.handle as string;
    if (o.session !== false) updateRun(f.db, run.id, { acp_session: 's-1' });
    const questions = await ask(d, handle, [storage(o.multi === true)]);
    return { id, run: run.id, handle, q: questions[0] as string };
  }

  const storage = (multi = false, field = 'question_1') => ({
    field,
    question: QUESTION,
    multi,
    options: [{ label: 'SQLite', description: 'embedded' }, { label: 'Postgres' }],
  });
  const cache = (field: string) => ({
    field,
    question: 'Which cache?',
    multi: false,
    options: [{ label: 'Redis' }, { label: 'None' }],
  });

  /** Die Session `handle` (der erste Spawn) fragt `questions` in einem Aufruf; die Rückfrage ist offen. */
  async function ask(
    d: EngineDeps,
    handle: string,
    questions: ReturnType<typeof storage>[],
  ): Promise<string[]> {
    const form = { toolCallId: `t-${handle}`, context: '', questions };
    const intake = await intakeQuestions(d, f.runtime.spawned[0] as SpawnSpec, form);
    f.runtime.asked.add(handle);
    return intake.questions;
  }

  /** Plant und führt die Aktionen des Issues aus, bis keine mehr kommt. */
  async function settleIssue(id: string, d: EngineDeps): Promise<void> {
    for (let n = 0; n < 5; n++) {
      const actions = forIssue(await plan(d), id);
      if (actions.length === 0) return;
      await runAll(actions, d);
    }
    throw new Error(`issue ${id} did not settle`);
  }

  const startResult = () =>
    JSON.parse(
      journal()
        .filter((e) => e.action === 'start_phase' && e.status === 'succeeded')
        .at(-1)?.payload_json ?? 'null',
    );

  describe('live answer', () => {
    test.each(cases)('$name: the session gets the answer and keeps running', async (c) => {
      const { id, run, handle, q } = await asked(c);
      await c.answer(q);
      const d = at(T_ANSWER, cfgOf(c));

      const actions = forIssue(await plan(d), id);
      expect(actions).toMatchObject([{ rule: '2.5', kind: 'resume', answer: { run, handle } }]);
      await runAll(actions, d);

      expect(statuses('resume')).toEqual(['started', 'succeeded']);
      expect(f.runtime.answered).toEqual([{ handle, content: c.content }]);
      expect(f.runtime.killed).toEqual([]);
      expect(f.runtime.parked).toEqual([]);
      expect(await f.runtime.alive(handle)).toBe(true);
      const work = await seen('backstube', id);
      expect(work.state).toBe('in_progress');
      expect(backstubeView(work).status).toBe('running');
      expect(backstubeView(work).attempts).toBe(1);
      expect(runOf(run)).toMatchObject({ status: 'running', asking_since: null });
      expect(kvGet(f.db, `asked_ms:${run}`)).toBe('300000');
    });

    test('a second ask in the same run: the answer covers only that call, asked_ms adds up', async () => {
      const { id, run, handle, q } = await asked();
      await decide(q, { choice: ['b'], reason: 'Scale.' });
      const d = at(T_ANSWER);
      await runAll(forIssue(await plan(d), id), d);
      expect(kvGet(f.db, `asked_ms:${run}`)).toBe('300000');
      const [second] = await ask(d, handle, [cache('question_1')]);
      await decide(second as string, { choice: ['a'] });
      const later = at('2026-06-01T10:10:00.000Z');

      await runAll(forIssue(await plan(later), id), later);

      expect(f.runtime.answered).toEqual([
        { handle, content: { question_1: 'Postgres', question_1_custom: 'Scale.' } },
        { handle, content: { question_1: 'Redis' } },
      ]);
      expect(kvGet(f.db, `asked_ms:${run}`)).toBe('600000');
      expect(kvGet(f.db, `ask_call:${run}`)).toBeUndefined();
    });

    test('a blocker removed by hand: the still open question gets »Still open: <id>«, no pick', async () => {
      const d = deps();
      const id = await heldIssue();
      await runAll(forIssue(await plan(d), id), d);
      const handle = (listRuns(f.db, { issues: [id] })[0] as RunRow).handle as string;
      const [s1, c2] = await ask(d, handle, [storage(), cache('question_2')]);
      await decide(s1 as string, { choice: ['b'] });
      await executeWrite(await human(), {
        kind: 'batch',
        ops: [{ op: 'issue.edit', id, remove: { blocked_by: [c2 as string] } }],
      });
      await syncNow(await human(), noSpawn);
      const later = at(T_ANSWER);

      await runAll(forIssue(await plan(later), id), later);

      expect(f.runtime.answered).toEqual([
        { handle, content: { question_1: 'Postgres', question_2_custom: `Still open: ${c2}` } },
      ]);
    });

    test('two questions in one call, the second created first: fields in order', async () => {
      const { id, handle, q } = await asked();
      await decide(q, { choice: ['b'] });
      const d = at(T_ANSWER);
      await runAll(forIssue(await plan(d), id), d);
      const [c2, s1] = await ask(d, handle, [cache('question_2'), storage(false, 'question_1')]);
      await decide(c2 as string, { choice: ['b'] });
      await decide(s1 as string, { choice: ['a'], reason: 'Small.' });
      const later = at('2026-06-01T10:10:00.000Z');

      await runAll(forIssue(await plan(later), id), later);

      const content = f.runtime.answered.at(-1)?.content ?? {};
      expect(content).toEqual({
        question_1: 'SQLite',
        question_1_custom: 'Small.',
        question_2: 'None',
      });
      expect(Object.keys(content)).toEqual(['question_1', 'question_1_custom', 'question_2']);
    });

    test.each([
      ['not_asking', (_run: string, handle: string) => f.runtime.asked.delete(handle)],
      ['no_open_call', (run: string) => kvDelete(f.db, `ask_call:${run}`)],
    ] as const)(
      'without a live answer to give (%s) the session is parked at once; the start takes over',
      async (reason, lose) => {
        const { id, run, handle, q } = await asked();
        lose(run, handle);
        await decide(q, { choice: ['a'] });
        const d = at(T_ANSWER);

        await runAll(forIssue(await plan(d), id), d);

        expect(statuses('resume')).toEqual(['started', 'succeeded']);
        const done = journal().find((e) => e.action === 'resume' && e.status === 'succeeded');
        expect(JSON.parse(done?.payload_json ?? '')).toEqual({ parked: reason });
        expect(f.runtime.answered).toEqual([]);
        expect(f.runtime.parked).toEqual([handle]);
        expect(runOf(run)).toMatchObject({
          status: 'parked',
          ended_at: T_ANSWER,
          asking_since: null,
        });
        expect(kvGet(f.db, `asked_ms:${run}`)).toBeUndefined();
        const work = await seen('backstube', id);
        expect(work.state).toBe('blocked');
        expect(backstubeView(work).status).toBe('waiting');

        await settleIssue(id, d);

        const resume = f.runtime.spawned[1]?.resume;
        if (reason === 'not_asking') expect(resume?.session).toBe('s-1');
        else {
          expect(resume).toBeUndefined();
          expect(startResult()).toMatchObject({ resume_fallback: 'call_missing' });
        }
      },
    );

    test('the session ends between batch and answer: asking stays, the next tick parks without attempt', async () => {
      const { id, run, handle, q } = await asked();
      await decide(q, { choice: ['a'] });
      vi.spyOn(f.runtime, 'answer').mockImplementation(() => {
        void f.runtime.kill(handle);
        return false;
      });
      const d = at(T_ANSWER);

      await runAll(forIssue(await plan(d), id), d);

      const done = journal().find((e) => e.action === 'resume' && e.status === 'succeeded');
      expect(JSON.parse(done?.payload_json ?? '')).toEqual({ answered: false });
      expect(runOf(run)).toMatchObject({ status: 'running', asking_since: T1 });
      expect(kvGet(f.db, `asked_ms:${run}`)).toBeUndefined();
      expect(forIssue(await plan(d), id)).toMatchObject([
        { rule: '2.8', kind: 'park', run, reason: 'lost' },
      ]);
    });
  });

  describe('start after park', () => {
    /** Wie `asked`, dann parkt das Fenster die Session, und die Antwort kommt danach. */
    async function parked(c: Partial<Case> & { session?: boolean } = {}) {
      const a = await asked(c);
      const d = at(WINDOW_END, cfgOf(c));
      await runAll(forIssue(await plan(d), a.id), d);
      expect(f.runtime.parked).toEqual([a.handle]);
      await (c.answer ?? ((q: string) => decide(q, { choice: ['a'] })))(a.q);
      return { ...a, d };
    }

    test.each(cases)('$name: the parked session is resumed with the answers', async (c) => {
      const { id, run, d } = await parked(c);

      await settleIssue(id, d);

      const [first, second] = f.runtime.spawned as [SpawnSpec, SpawnSpec];
      expect(second.resume).toEqual({
        session: 's-1',
        prompt: `${PREFIX}1. "${QUESTION}" → ${c.line}.${SUFFIX}`,
      });
      expect(second.prompt).toBe(first.prompt);
      expect(second.cwd).toBe(first.cwd);
      const latest = listRuns(f.db, { issues: [id] }).at(-1);
      expect(latest).toMatchObject({ status: 'running', resumed_from: run });
      expect(startResult()).toMatchObject({ run: latest?.id, resumed_from: run });
      const work = await seen('backstube', id);
      expect(backstubeView(work)).toMatchObject({ status: 'running', attempts: 1 });
      expect(backstubeView(work).session).toBe(latest?.id);
    });

    test('the human lifts the block of an open question: the resume prompt names it still open', async () => {
      const { id, q, d } = await parked({ answer: async () => {} });
      await resumeIssue(await human(), id);
      await syncNow(await human(), noSpawn);

      await settleIssue(id, d);

      expect(f.runtime.spawned[1]?.resume?.prompt).toBe(
        `${PREFIX}1. "${QUESTION}" → still open (${q}).${SUFFIX}`,
      );
    });

    test('vetoes from kv follow the answers; entries without an answer are skipped; the key goes', async () => {
      const open = await f.issue({
        title: 'Open?',
        type: 'decision',
        decision: {
          options: [
            { key: 'a', title: 'Yes', consequence: '' },
            { key: 'b', title: 'No', consequence: '' },
          ],
        },
      });
      const { id, q, d } = await parked({
        answer: (x) => decide(x, { choice: ['b'], reason: 'Scale.' }),
      });
      kvSet(
        f.db,
        `resume_vetoes:${id}`,
        JSON.stringify([
          { id: q, old: 'SQLite' },
          { id: open, old: 'Yes' },
        ]),
      );

      await settleIssue(id, d);

      expect(f.runtime.spawned[1]?.resume?.prompt).toBe(
        `${PREFIX}1. "${QUESTION}" → "Postgres" (by human), note: "Scale.".${SUFFIX} ` +
          `The human vetoed the answer to "${QUESTION}" ("SQLite") and decided "Postgres", note: "Scale.". ` +
          'Revise what you built on the old answer, then continue the phase.',
      );
      expect(kvGet(f.db, `resume_vetoes:${id}`)).toBeUndefined();
    });

    test('a second ask answered after park: the resume prompt lists only that call, in field order', async () => {
      const { id, run, handle, q } = await asked();
      await decide(q, { choice: ['b'] });
      const d = at(T_ANSWER);
      await runAll(forIssue(await plan(d), id), d);
      const [c2, s1] = await ask(d, handle, [cache('question_2'), storage(false, 'question_1')]);
      const end = at('2026-06-01T12:05:00.000Z');
      await runAll(forIssue(await plan(end), id), end);
      expect(f.runtime.parked).toEqual([handle]);
      await decide(c2 as string, { choice: ['a'] });
      await decide(s1 as string, { choice: ['a'] });

      await settleIssue(id, end);

      expect(f.runtime.spawned[1]?.resume?.prompt).toBe(
        `${PREFIX}1. "${QUESTION}" → "SQLite" (by human); 2. "Which cache?" → "Redis" (by human).${SUFFIX}`,
      );
      expect(kvGet(f.db, `ask_call:${run}`)).toBeUndefined();
    });

    test('a crash before the start is committed keeps the vetoes for the next start', async () => {
      const { id, q, d } = await parked();
      kvSet(f.db, `resume_vetoes:${id}`, JSON.stringify([{ id: q, old: 'Postgres' }]));
      const crashing = at(WINDOW_END, {
        hooks: {
          crashPoint: (a, point) => {
            if (a.kind === 'start_phase' && point === 'run_inserted') throw new Error('crash');
          },
        },
      });
      await expect(settleIssue(id, crashing)).rejects.toThrow('crash');
      expect(f.runtime.spawned).toHaveLength(1);

      await settleIssue(id, d);

      expect(f.runtime.spawned[1]?.resume?.prompt).toContain(
        `The human vetoed the answer to "${QUESTION}" ("Postgres") and decided "SQLite".`,
      );
      expect(kvGet(f.db, `resume_vetoes:${id}`)).toBeUndefined();
    });

    test('a failing spawn of the resume keeps the parked session for the next start', async () => {
      const { id, run, q } = await parked();
      kvSet(f.db, `resume_vetoes:${id}`, JSON.stringify([{ id: q, old: 'Postgres' }]));
      vi.spyOn(f.runtime, 'spawn').mockRejectedValueOnce(new Error('boom'));
      // Drei Versuche: Der gescheiterte Spawn ist der zweite, der dritte setzt fort.
      const limits = { ...f.cfg.limits, attempts: 3 };

      await settleIssue(id, at(WINDOW_END, { cfg: { ...f.cfg, limits } }));

      expect(statuses('start_phase')).toEqual([
        'started',
        'succeeded',
        'started',
        'failed',
        'started',
        'succeeded',
      ]);
      const second = f.runtime.spawned[1] as SpawnSpec;
      expect(second.resume?.session).toBe('s-1');
      expect(second.resume?.prompt).toContain('The human vetoed the answer');
      expect(listRuns(f.db, { issues: [id] }).at(-1)).toMatchObject({ resumed_from: run });
      expect(backstubeView(await seen('backstube', id)).attempts).toBe(2);
    });

    test.each([
      ['no_session', { session: false }, async () => {}],
      [
        'cwd_missing',
        {},
        async () => rm(f.runtime.spawned[0]?.cwd as string, { recursive: true, force: true }),
      ],
      ['call_missing', {}, async (run: string) => kvDelete(f.db, `ask_call:${run}`)],
    ] as const)(
      '%s: the phase starts fresh without attempt and the reason is journaled',
      async (reason, o, between) => {
        const { id, run, d } = await parked(o);
        await between(run);
        kvSet(f.db, `resume_vetoes:${id}`, JSON.stringify([{ id: 'bk-x', old: 'x' }]));

        await settleIssue(id, d);

        const [first, second] = f.runtime.spawned as [SpawnSpec, SpawnSpec];
        expect(second.resume).toBeUndefined();
        expect(second.prompt).toBe(first.prompt);
        expect(startResult()).toMatchObject({ resume_fallback: reason });
        expect(listRuns(f.db, { issues: [id] }).at(-1)).toMatchObject({ resumed_from: null });
        expect(backstubeView(await seen('backstube', id)).attempts).toBe(1);
        expect(kvGet(f.db, `resume_vetoes:${id}`)).toBeUndefined();
        // Den offenen Aufruf eines nicht fortgesetzten Runs räumt der Reaper ab, nicht der Start.
        expect(kvGet(f.db, `ask_call:${run}`) !== undefined).toBe(reason !== 'call_missing');
      },
    );

    test('cwd_changed: prepare yields another path, the phase starts fresh there', async () => {
      const { id } = await parked();
      const other = join(f.paths.dir, 'elsewhere');
      await mkdir(other, { recursive: true });
      const base = deps({ now: () => new Date(WINDOW_END) });
      const real = base.workdirs;
      const workdirs = {
        ...real,
        prepare: async (i: Parameters<typeof real.prepare>[0]) => {
          const p = await real.prepare(i);
          return 'cwd' in p ? { ...p, cwd: other } : p;
        },
      };

      await settleIssue(id, { ...base, workdirs });

      const second = f.runtime.spawned[1] as SpawnSpec;
      expect(second.resume).toBeUndefined();
      expect(second.cwd).toBe(other);
      expect(startResult()).toMatchObject({ resume_fallback: 'cwd_changed' });
    });

    test.each([
      ['with questions of the lost run: run_missing', true, 'run_missing'],
      ['without questions: a plain start', false, undefined],
    ] as const)(
      'backstube.session names a run without a row, %s',
      async (_n, withQuestion, reason) => {
        const id = await heldIssue(['backstube.phase=run', 'backstube.session=bs-lost-1']);
        if (withQuestion) {
          const q = await f.issue({
            title: QUESTION,
            type: 'decision',
            decision: {
              options: [
                { key: 'a', title: 'SQLite', consequence: '' },
                { key: 'b', title: 'Postgres', consequence: '' },
              ],
              own: true,
            },
            props: [
              `backstube.asked_by=${id}`,
              'backstube.ask:={"run":"bs-lost-1","field":"question_1"}',
            ],
          });
          await decide(q, { choice: ['a'] });
        }
        const d = deps();

        await settleIssue(id, d);

        expect(f.runtime.spawned).toHaveLength(1);
        expect(f.runtime.spawned[0]?.resume).toBeUndefined();
        expect(f.runtime.spawned[0]?.prompt.startsWith('Backstube worker.')).toBe(true);
        const result = startResult();
        if (reason === undefined) expect(result).not.toHaveProperty('resume_fallback');
        else expect(result).toMatchObject({ resume_fallback: reason });
      },
    );
  });

  describe('veto with resume (rueckfragen.md §2.7)', () => {
    const VETO =
      `The human vetoed the answer to "${QUESTION}" ("SQLite") and decided "Postgres", ` +
      'note: "Scale.". Revise what you built on the old answer, then continue the phase.';

    /** Die Triage beantwortet die Rückfrage (Route `answered`), live geantwortet läuft die Session weiter. */
    async function answeredByTriage() {
      const a = await asked({ triage: true });
      await editIssue(await f.as('bs-triage'), a.q, { props: ['backstube.route=answered'] });
      await decide(a.q, { choice: ['a'] }, 'bs-triage');
      const d = at(T_ANSWER, cfgOf({ triage: true }));
      await runAll(forIssue(await plan(d), a.id), d);
      expect(f.runtime.answered).toHaveLength(1);
      expect(runOf(a.run)).toMatchObject({ status: 'running', asking_since: null });
      return { ...a, d };
    }

    /** Der Mensch öffnet die Frage wieder, der nächste Tick bucht das Veto (Regel 2.10). */
    async function veto(q: string, d: EngineDeps): Promise<void> {
      await reopenIssue(await human(), q, { reason: 'Not for this service.' });
      await syncNow(await human(), noSpawn);
      const actions = forIssue(await plan(d), q);
      expect(actions).toMatchObject([{ rule: '2.10', kind: 'veto' }]);
      await runAll(actions, d);
    }

    test('a running session is parked and resumed with the veto prompt', async () => {
      const { id, run, handle, q, d } = await answeredByTriage();

      await veto(q, d);

      expect(f.runtime.parked).toEqual([handle]);
      expect(runOf(run)).toMatchObject({ status: 'parked', ended_at: T_ANSWER });
      expect(JSON.parse(kvGet(f.db, `resume_vetoes:${id}`) ?? 'null')).toEqual([
        { id: q, old: 'SQLite' },
      ]);
      const work = await seen('backstube', id);
      expect(work).toMatchObject({ state: 'blocked', blocked_by: [q] });
      expect(backstubeView(work).status).toBe('waiting');

      await decide(q, { choice: ['b'], reason: 'Scale.' });
      await settleIssue(id, d);

      expect(f.runtime.spawned[1]?.resume).toEqual({
        session: 's-1',
        prompt: `Backstube resume. ${VETO}`,
      });
      expect(listRuns(f.db, { issues: [id] }).at(-1)).toMatchObject({ resumed_from: run });
      expect(backstubeView(await seen('backstube', id)).attempts).toBe(1);
      expect(kvGet(f.db, `resume_vetoes:${id}`)).toBeUndefined();
    });

    test('a veto against invalid resumes with "not answered" as the old label', async () => {
      const a = await asked({ triage: true });
      const triage = await f.as('bs-triage');
      await editIssue(triage, a.q, { props: ['backstube.route=invalid'] });
      await moveIssue(triage, a.q, { to: 'rejected', reason: 'Not a question.' });
      await syncNow(triage, noSpawn);
      const d = at(T_ANSWER, cfgOf({ triage: true }));
      await runAll(forIssue(await plan(d), a.id), d);
      expect(f.runtime.answered).toEqual([
        { handle: a.handle, content: { question_1_custom: 'Not answered: Not a question.' } },
      ]);

      await veto(a.q, d);

      expect(f.runtime.parked).toEqual([a.handle]);
      await decide(a.q, { choice: ['b'], reason: 'Scale.' });
      await settleIssue(a.id, d);

      expect(f.runtime.spawned[1]?.resume?.prompt).toBe(
        `Backstube resume. ${VETO.replace('("SQLite")', '("not answered")')}`,
      );
    });

    test.each([
      ['an asking session is parked', false],
      ['a parked session', true],
    ])('%s: the veto follows the answers in the resume prompt', async (_name, parkFirst) => {
      const { id, run, handle, q, d } = await answeredByTriage();
      const [c2] = await ask(d, handle, [cache('question_1')]);
      if (parkFirst) {
        const end = at('2026-06-01T12:05:00.000Z', cfgOf({ triage: true }));
        await runAll(forIssue(await plan(end), id), end);
        expect(runOf(run)?.status).toBe('parked');
      }

      await veto(q, d);

      expect(f.runtime.parked).toEqual([handle]);
      expect(runOf(run)?.status).toBe('parked');
      expect(backstubeView(await seen('backstube', id)).status).toBe('waiting');
      expect(JSON.parse(kvGet(f.db, `resume_vetoes:${id}`) ?? 'null')).toEqual([
        { id: q, old: 'SQLite' },
      ]);

      await decide(q, { choice: ['b'], reason: 'Scale.' });
      await decide(c2 as string, { choice: ['a'] }, 'bs-triage');
      await settleIssue(id, d);

      expect(f.runtime.spawned[1]?.resume?.prompt).toBe(
        `${PREFIX}1. "Which cache?" → "Redis" (by triage).${SUFFIX} ${VETO}`,
      );
    });
  });
});

describe('run bookkeeping', () => {
  test('kill ends the session and books attempts; close_run closes a dead run', async () => {
    const id = await heldIssue(['backstube.status=failed']);
    await syncNow(await f.as('backstube'), noSpawn);
    const handle = await f.runtime.spawn({
      run: 'x',
      issue: id,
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
    const live = runRow(id, { handle });
    const dead = runRow(id, { handle: 'gone' });
    const d = deps();

    await executeAction(
      {
        rule: '2.2',
        kind: 'kill',
        issue: id,
        run: live.id,
        handle,
        runStatus: 'failed',
        attempts: 1,
      },
      d,
    );
    await executeAction(
      { rule: '2.2', kind: 'close_run', issue: id, run: dead.id, runStatus: 'done' },
      d,
    );

    expect(f.runtime.killed).toEqual([handle]);
    expect(runOf(live.id)).toMatchObject({ status: 'failed', ended_at: T1 });
    expect(runOf(dead.id)).toMatchObject({ status: 'done', ended_at: T1 });
    expect(backstubeView(await seen('backstube', id)).attempts).toBe(1);
    expect(journal().find((e) => e.action === 'kill')?.run_id).toBe(live.id);
  });

  test('book_crash closes the run and sets failed; stall kills and sets stalled', async () => {
    const crashed = await heldIssue(['backstube.status=running']);
    const stalled = await heldIssue(['backstube.status=running']);
    await syncNow(await f.as('backstube'), noSpawn);
    const r1 = runRow(crashed);
    const handle = await f.runtime.spawn({
      run: 'y',
      issue: stalled,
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
    const r2 = runRow(stalled, { handle });
    const d = deps();

    await executeAction(
      { rule: '2.3', kind: 'book_crash', issue: crashed, run: r1.id, attempts: 1 },
      d,
    );
    await executeAction(
      { rule: '2.7', kind: 'stall', issue: stalled, run: r2.id, handle, attempts: 1 },
      d,
    );

    expect(runOf(r1.id)).toMatchObject({ status: 'failed', ended_at: T1 });
    expect(runOf(r2.id)).toMatchObject({ status: 'stalled', ended_at: T1 });
    expect(f.runtime.killed).toEqual([handle]);
    expect((await seen('backstube', crashed)).props).toMatchObject({
      'backstube.status': 'failed',
      'backstube.attempts': 1,
    });
    expect((await seen('backstube', stalled)).props).toMatchObject({
      'backstube.status': 'stalled',
      'backstube.attempts': 1,
    });
  });

  test('stall notifies stalled with issue, order and phase', async () => {
    const id = await heldIssue(['backstube.status=running']);
    await syncNow(await f.as('backstube'), noSpawn);
    const handle = await f.runtime.spawn({
      run: 'y',
      issue: id,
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
    const r = runRow(id, { handle });
    const notices: Notice[] = [];

    await executeAction(
      { rule: '2.7', kind: 'stall', issue: id, run: r.id, handle, attempts: 1, order: 2 },
      deps({ notify: async (n) => void notices.push(n) }),
    );

    expect(notices).toMatchObject([{ event: 'stalled', rule: '2.7', issue: id, order: 2 }]);
    expect(notices[0]?.text).toContain(id);
  });

  test('a stall whose title cannot be read still sends the notice with the issue ID as title', async () => {
    const id = await heldIssue(['backstube.status=running']);
    await syncNow(await f.as('backstube'), noSpawn);
    const handle = await f.runtime.spawn({
      run: 'y',
      issue: id,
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
    const r = runRow(id, { handle });
    // Der letzte Zugriff als `backstube` ist das Lesen des Titels für die Meldung.
    let calls = 0;
    const probe = deps({
      as: async (role) => {
        calls++;
        return f.as(role);
      },
    });
    const notify = vi.fn(async () => {});
    await executeAction(
      { rule: '2.7', kind: 'stall', issue: id, run: r.id, handle, attempts: 1 },
      { ...probe, notify },
    );
    expect(notify).toHaveBeenCalledOnce();
    const total = calls;

    const id2 = await heldIssue(['backstube.status=running']);
    await syncNow(await f.as('backstube'), noSpawn);
    const handle2 = await f.runtime.spawn({
      run: 'z',
      issue: id2,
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
    const r2 = runRow(id2, { handle: handle2 });
    let n = 0;
    const failing = vi.fn(async () => {});
    const ok = await executeAction(
      { rule: '2.7', kind: 'stall', issue: id2, run: r2.id, handle: handle2, attempts: 1 },
      deps({
        as: async (role) => {
          if (++n === total) throw new BackeError('not_found', 'gone');
          return f.as(role);
        },
        notify: failing,
      }),
    );

    expect(ok).toBe(true);
    expect(failing).toHaveBeenCalledOnce();
    expect(failing).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'stalled', issue: id2, text: expect.stringContaining(id2) }),
    );
    expect((await seen('backstube', id2)).props).toMatchObject({ 'backstube.status': 'stalled' });
  });

  test('a kill without a known runtime fails in the journal and does not throw', async () => {
    const id = await heldIssue();
    const r = runRow(id, { harness: 'unknown', handle: 'h' });

    await executeAction(
      { rule: '2.1', kind: 'kill', issue: id, run: r.id, handle: 'h', runStatus: 'killed' },
      deps(),
    );

    expect(statuses('kill')).toEqual(['started', 'failed']);
    expect(runOf(r.id)?.status).toBe('running');
  });
});

describe('brake on systemic harness failures (backstube.md §2.6.5)', () => {
  test('crash, stall and failed close of three sessions in a row without a turn pause everything and notify paused', async () => {
    const [a, b, c] = [
      await heldIssue(['backstube.status=running']),
      await heldIssue(['backstube.status=running']),
      await heldIssue(['backstube.status=failed']),
    ];
    await syncNow(await f.as('backstube'), noSpawn);
    const handle = await f.runtime.spawn({
      run: 'y',
      issue: b,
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
    const [r1, r2, r3] = [runRow(a), runRow(b, { handle }), runRow(c)];
    const notices: Notice[] = [];
    const d = deps({ notify: async (n) => void notices.push(n) });

    await executeAction({ rule: '2.3', kind: 'book_crash', issue: a, run: r1.id, attempts: 1 }, d);
    await executeAction(
      { rule: '2.7', kind: 'stall', issue: b, run: r2.id, handle, attempts: 1 },
      d,
    );
    expect(readPaused(f.db).all).toBe(false);
    await executeAction(
      { rule: '2.2', kind: 'close_run', issue: c, run: r3.id, runStatus: 'failed', attempts: 1 },
      d,
    );

    expect(readPaused(f.db).all).toBe(true);
    expect(readHarnessPause(f.db)).toEqual({ harness: 'fake', runs: [r1.id, r2.id, r3.id] });
    expect(statuses('pause')).toEqual(['succeeded']);
    expect(notices.filter((n) => n.event === 'paused')).toMatchObject([
      { event: 'paused', rule: '2.2', text: expect.stringContaining('fake') },
    ]);
    expect(notices.find((n) => n.event === 'paused')?.text).toContain('backe loop resume');
  });

  test('a session closed as done does not count', async () => {
    const ids = [
      await heldIssue(['backstube.status=running']),
      await heldIssue(['backstube.status=running']),
      await heldIssue(['backstube.status=done']),
    ];
    await syncNow(await f.as('backstube'), noSpawn);
    const runs = ids.map((id) => runRow(id));
    const d = deps();

    await executeAction(
      { rule: '2.3', kind: 'book_crash', issue: ids[0] as string, run: runs[0]?.id, attempts: 1 },
      d,
    );
    await executeAction(
      { rule: '2.3', kind: 'book_crash', issue: ids[1] as string, run: runs[1]?.id, attempts: 1 },
      d,
    );
    await executeAction(
      {
        rule: '2.2',
        kind: 'close_run',
        issue: ids[2] as string,
        run: runs[2]?.id as string,
        runStatus: 'done',
      },
      d,
    );

    expect(readPaused(f.db).all).toBe(false);
  });
});

describe('merge and slots', () => {
  test('enqueue_merge queues a job; without a repo it holds the issue', async () => {
    const withRepo = await heldIssue(['backstube.repo=webapp']);
    const without = await heldIssue();
    await syncNow(await f.as('backstube'), noSpawn);
    const d = deps();

    await executeAction({ rule: '3.1', kind: 'enqueue_merge', issue: withRepo }, d);
    await executeAction({ rule: '3.1', kind: 'enqueue_merge', issue: without }, d);

    expect(listMergeJobs(f.db)).toMatchObject([
      {
        issue_id: withRepo,
        kind: 'issue',
        repo: 'webapp',
        target: 'default',
        branch: `backstube/${withRepo}`,
        status: 'pending',
      },
    ]);
    expect((await seen('backstube', without)).state).toBe('on_hold');
  });

  test('enqueue_merge holds an issue with backstube.target sprint instead of merging into default_ref', async () => {
    const id = await heldIssue(['backstube.repo=webapp', 'backstube.target=sprint']);
    await syncNow(await f.as('backstube'), noSpawn);

    await executeAction({ rule: '3.1', kind: 'enqueue_merge', issue: id }, deps());

    expect(listMergeJobs(f.db)).toEqual([]);
    const issue = await seen('backstube', id);
    expect(issue.state).toBe('on_hold');
  });

  test('enqueue_merge queues a docs job for an issue with split.json or after a close session', async () => {
    const manifest = await heldIssue(['backstube.repo=webapp']);
    const closed = await heldIssue(['backstube.repo=webapp']);
    const plain = await heldIssue(['backstube.repo=webapp']);
    const owner = await f.b.context();
    await addAttachment(owner, manifest, {
      name: 'split.json',
      source: { kind: 'json', text: '{}' },
    });
    await f.issue({ title: 'Part', parent: closed });
    runRow(closed, { phase: 'close', status: 'done' });
    await syncNow(owner, noSpawn);
    await syncNow(await f.as('backstube'), noSpawn);
    const d = deps();

    for (const issue of [manifest, closed, plain]) {
      await executeAction({ rule: '3.1', kind: 'enqueue_merge', issue }, d);
    }

    expect(listMergeJobs(f.db).map((j) => [j.issue_id, j.kind])).toEqual([
      [manifest, 'docs'],
      [closed, 'docs'],
      [plain, 'issue'],
    ]);
  });

  test('enqueue_merge queues an issue job when the close session belongs to an earlier round', async () => {
    const id = await heldIssue(['backstube.repo=webapp']);
    const previous = insertMergeJob(f.db, {
      issue_id: id,
      kind: 'docs',
      repo: 'webapp',
      target: 'default',
      branch: `backstube/${id}`,
    });
    updateMergeJob(f.db, previous.id, { status: 'merged' });
    runRow(id, { phase: 'close', status: 'done', started_at: '2026-06-01T10:00:00.000Z' });
    runRow(id, { phase: 'build', status: 'done', started_at: '2026-06-01T10:01:00.000Z' });
    await syncNow(await f.as('backstube'), noSpawn);

    await executeAction({ rule: '3.1', kind: 'enqueue_merge', issue: id }, deps());

    expect(listMergeJobs(f.db).map((j) => j.kind)).toEqual(['docs', 'issue']);
  });

  test('enqueue_merge queues an issue job after a reopen even when integrate ran in the new round', async () => {
    const id = await heldIssue(['backstube.repo=webapp']);
    const previous = insertMergeJob(f.db, {
      issue_id: id,
      kind: 'docs',
      repo: 'webapp',
      target: 'default',
      branch: `backstube/${id}`,
    });
    updateMergeJob(f.db, previous.id, { status: 'merged' });
    runRow(id, { phase: 'close', status: 'done', started_at: '2026-06-01T10:00:00.000Z' });
    runRow(id, { phase: 'build', status: 'done', started_at: '2026-06-01T10:01:00.000Z' });
    runRow(id, { phase: 'integrate', status: 'done', started_at: '2026-06-01T10:02:00.000Z' });
    await syncNow(await f.as('backstube'), noSpawn);

    await executeAction({ rule: '3.1', kind: 'enqueue_merge', issue: id }, deps());

    expect(listMergeJobs(f.db).map((j) => j.kind)).toEqual(['docs', 'issue']);
  });

  test('enqueue_merge keeps a docs job after a close session that went through integrate', async () => {
    const id = await heldIssue(['backstube.repo=webapp']);
    await f.issue({ title: 'Part', parent: id });
    runRow(id, { phase: 'close', status: 'done', started_at: '2026-06-01T10:00:00.000Z' });
    runRow(id, { phase: 'integrate', status: 'done', started_at: '2026-06-01T10:01:00.000Z' });
    await syncNow(await f.b.context(), noSpawn);
    await syncNow(await f.as('backstube'), noSpawn);

    await executeAction({ rule: '3.1', kind: 'enqueue_merge', issue: id }, deps());

    expect(listMergeJobs(f.db).map((j) => j.kind)).toEqual(['docs']);
  });

  test('enqueue_merge keeps a docs job when the failed docs job went through integrate and review', async () => {
    const id = await heldIssue(['backstube.repo=webapp']);
    await f.issue({ title: 'Part', parent: id });
    runRow(id, { phase: 'close', status: 'done', started_at: '2026-06-01T10:00:00.000Z' });
    const failed = insertMergeJob(f.db, {
      issue_id: id,
      kind: 'docs',
      repo: 'webapp',
      target: 'default',
      branch: `backstube/${id}`,
    });
    updateMergeJob(f.db, failed.id, { status: 'conflict' });
    runRow(id, { phase: 'integrate', status: 'done', started_at: '2026-06-01T10:01:00.000Z' });
    runRow(id, { phase: 'review', status: 'done', started_at: '2026-06-01T10:02:00.000Z' });
    await syncNow(await f.b.context(), noSpawn);
    await syncNow(await f.as('backstube'), noSpawn);

    await executeAction({ rule: '3.1', kind: 'enqueue_merge', issue: id }, deps());

    expect(listMergeJobs(f.db).map((j) => j.kind)).toEqual(['docs', 'docs']);
  });

  test('an ordinary issue with a hand-made sub-issue queues an issue job', async () => {
    const id = await heldIssue([
      'backstube.workflow=superpowers',
      'backstube.repo=webapp',
      'backstube.phase=merge',
      'backstube.status=done',
    ]);
    await f.issue({ title: 'Hand-made', parent: id });
    await syncNow(await f.b.context(), noSpawn);
    await syncNow(await f.as('backstube'), noSpawn);

    await executeAction({ rule: '3.1', kind: 'enqueue_merge', issue: id }, deps());

    expect(listMergeJobs(f.db)).toMatchObject([{ issue_id: id, kind: 'issue' }]);
  });

  test('requeue_job puts a running job back to pending', async () => {
    const id = await heldIssue();
    const job = insertMergeJob(f.db, { issue_id: id, repo: 'r', target: 'default', branch: 'b' });
    updateMergeJob(f.db, job.id, { status: 'running', step: 'verify' });

    await executeAction({ rule: '2.9', kind: 'requeue_job', job: job.id }, deps());

    expect(listMergeJobs(f.db)[0]).toMatchObject({ status: 'pending', step: null });
  });
});

describe('merge queue actions (backstube.md §2.6.3)', () => {
  let mf: MergeFixture;

  async function merging(): Promise<void> {
    mf = await mergeFixture({ assignee: 'bs-w1' });
    f = mf;
  }

  test('start_job of a job that is no longer pending, and abort_job of a job that does not run here, skip', async () => {
    await merging();
    updateMergeJob(mf.db, mf.jobId, { status: 'merged' });
    const d = mf.deps();

    await executeAction({ rule: '3.3', kind: 'start_job', job: mf.jobId, issue: mf.id }, d);
    await executeAction({ rule: '2.1', kind: 'abort_job', job: mf.jobId, issue: mf.id }, d);

    expect(d.activeJobs.size).toBe(0);
    expect(mf.job()).toMatchObject({ status: 'merged' });
    const skipped = readJournal(mf.db, { limit: 20 })
      .events.filter((e) => e.status === 'skipped')
      .map((e) => e.action)
      .sort();
    expect(skipped).toEqual(['abort_job', 'start_job']);
  });

  test('start_job against an issue that changed since planning starts nothing', async () => {
    await merging();
    const d = mf.deps();
    const a: Action = {
      rule: '3.3',
      kind: 'start_job',
      job: mf.jobId,
      issue: mf.id,
      expect: { state: 'in_progress', attempts: 0, round: 0 },
    };

    expect(await executeAction(a, d)).toBe(false);

    expect(d.activeJobs.size).toBe(0);
    expect(mf.job()).toMatchObject({ status: 'pending', started_at: null });
  });
});

describe('split (backstube.md §2.5.5)', () => {
  let mf: MergeFixture;
  const PLAN_FILES = { 'docs/plans/p1.md': 'one\n', 'docs/plans/p2.md': 'two\n' };
  const planPart = (key: string, extra: Record<string, unknown> = {}) => ({
    key,
    title: `Part ${key}`,
    plan: `docs/plans/${key}.md`,
    ...extra,
  });
  const twoPlans = { source: 'plans', parts: [planPart('p1'), planPart('p2')] };

  /**
   * Ein Issue in `superpowers`, das `bs-w1` hält: die teilende Phase (`splitting`) ist als Run
   * beendet, der Worker hat auf `build` mit `done` weitergesetzt und `split.json` angehängt. Der
   * Merge-Job der Fixture ist erledigt, damit er den Split nicht aufhält.
   */
  async function splitting(
    manifest: unknown,
    opts: {
      files?: Record<string, string>;
      config?: Record<string, unknown>;
      splitting?: string;
    } = {},
  ): Promise<void> {
    mf = await mergeFixture({
      assignee: 'bs-w1',
      state: 'in_progress',
      phase: 'build',
      props: ['backstube.workflow=superpowers', 'backstube.status=done'],
      files: opts.files ?? PLAN_FILES,
      ...(opts.config === undefined ? {} : { config: opts.config }),
    });
    f = mf;
    updateMergeJob(mf.db, mf.jobId, { status: 'merged' });
    insertRun(mf.db, {
      issue_id: mf.id,
      phase: opts.splitting ?? 'plan',
      slot: 'bs-w1',
      harness: 'fake',
      cwd: mf.worktree,
      handle: 'h-plan',
      status: 'done',
      started_at: T1,
      heartbeat_at: T1,
    });
    await attachManifest(manifest);
  }

  /** Hängt `manifest` als JSON an, Bytes unverändert als Datei. */
  async function attachManifest(manifest: unknown): Promise<void> {
    await addAttachment(await mf.b.context(), mf.id, {
      name: 'split.json',
      source:
        manifest instanceof Uint8Array
          ? { kind: 'file', fileName: 'split.json', content: manifest }
          : { kind: 'json', text: JSON.stringify(manifest) },
    });
  }

  const splitAction = (): Action => ({
    rule: '3.1',
    kind: 'split',
    issue: mf.id,
    workflow: 'superpowers',
  });
  const hasManifest = (i: Issue) => (i.attachments ?? []).some((a) => a.name === 'split.json');
  const lastComment = async () =>
    (await listIssueComments(await mf.as('backstube'), mf.id)).at(-1)?.body.trim();
  const gateKey = () => `split_gate:${mf.id}`;
  const decisions = async () => {
    const { snapshot } = await openSnapshot(await mf.as('backstube'));
    return [...snapshot.issues.values()]
      .map((s) => s.data)
      .filter((i) => i.props?.['backstube.asked_by'] === mf.id);
  };

  /** Der Mensch beantwortet die Freigabe; `resume` steht für Regel 2.5. */
  async function answer(chosen: 'approve' | 'revise' | 'cancel' | 'cancelled'): Promise<void> {
    const decision = kvGet(mf.db, gateKey()) as string;
    const owner = await mf.b.context();
    if (chosen === 'cancelled') await moveIssue(owner, decision, { to: 'cancelled' });
    else await decideIssue(owner, decision, { choice: [chosen] });
    await resumeIssue(owner, mf.id);
  }

  test('an invalid manifest fails the plan phase with a comment and removes split.json', async () => {
    await splitting({ source: 'plans', parts: [planPart('p1'), planPart('p1')] });

    expect(await executeAction(splitAction(), mf.deps())).toBe(true);

    const issue = await mf.read(mf.id);
    expect(hasManifest(issue)).toBe(false);
    expect(issue.props).toMatchObject({
      'backstube.phase': 'plan',
      'backstube.status': 'failed',
      'backstube.attempts': 1,
    });
    expect(await lastComment()).toContain("Duplicate key 'p1'");
    expect(await decisions()).toEqual([]);
  });

  test('a missing plan in the branch is invalid', async () => {
    await splitting({ source: 'plans', parts: [planPart('p1'), planPart('p3')] });

    await executeAction(splitAction(), mf.deps());

    const issue = await mf.read(mf.id);
    expect(hasManifest(issue)).toBe(false);
    expect(issue.props).toMatchObject({ 'backstube.status': 'failed', 'backstube.attempts': 1 });
    expect(await lastComment()).toContain('docs/plans/p3.md');
    expect(await lastComment()).not.toContain('docs/plans/p1.md');
  });

  test('a single part continues in the issue with backstube.plan', async () => {
    await splitting({ source: 'plans', parts: [planPart('p1')] });

    await executeAction(splitAction(), mf.deps());

    const issue = await mf.read(mf.id);
    expect(hasManifest(issue)).toBe(false);
    expect(issue.props).toMatchObject({
      'backstube.phase': 'build',
      'backstube.status': 'done',
      'backstube.plan': 'docs/plans/p1.md',
    });
    expect(await lastComment()).toContain('single part');
    expect(await decisions()).toEqual([]);
    expect(kinds(forIssue(await planOf(mf.deps()), mf.id))).toEqual(['start_phase']);
  });

  test('with gates.split the split asks once and blocks the issue', async () => {
    await splitting(twoPlans);
    const d = mf.deps();
    const planned = forIssue(await planOf(d), mf.id);
    expect(planned).toMatchObject([{ rule: '3.1', kind: 'split', workflow: 'superpowers' }]);

    await runAll(planned, d);

    const [decision] = await decisions();
    expect(decision).toMatchObject({
      title: `Split ${mf.id} into sub-issues?`,
      assignee: mf.b.handle,
      type: 'decision',
      decision: { options: splitApprovalOptions(mf.id), recommended: 'approve' },
      props: { 'backstube.asked_by': mf.id },
    });
    expect(decision?.decision).not.toHaveProperty('own');
    expect(decision?.props).toEqual({ 'backstube.asked_by': mf.id });
    const { snapshot } = await openSnapshot(await mf.as('backstube'));
    const body = snapshot.issues.get(decision?.id as string)?.body ?? '';
    expect(body).toContain('- p2 Part p2 (depends on p1)');
    expect(body).toMatch(/- approve.*\n- revise.*\n- cancel/);
    expect(kvGet(mf.db, gateKey())).toBe(decision?.id);
    const issue = await mf.read(mf.id);
    expect(issue).toMatchObject({ state: 'blocked', blocked_by: [decision?.id] });
    expect(hasManifest(issue)).toBe(true);

    expect(forIssue(await planOf(d), mf.id).map((a) => a.kind)).not.toContain('split');
    await executeAction(splitAction(), d);
    expect(await decisions()).toHaveLength(1);
  });

  test('revise returns to plan, removes split.json and forgets the gate; the next manifest asks again', async () => {
    await splitting(twoPlans);
    await executeAction(splitAction(), mf.deps());
    const first = kvGet(mf.db, gateKey());
    await answer('revise');

    await executeAction(splitAction(), mf.deps());

    const issue = await mf.read(mf.id);
    expect(issue.state).toBe('in_progress');
    expect(issue.props?.['backstube.phase']).toBe('plan');
    expect(issue.props).not.toHaveProperty(['backstube.status']);
    expect(hasManifest(issue)).toBe(false);
    expect(kvGet(mf.db, gateKey())).toBeUndefined();
    expect(await lastComment()).toContain(first as string);

    // Die neue `plan`-Session schreibt ein neues Manifest und schließt mit `done` ab.
    await editIssue(await mf.b.context(), mf.id, {
      props: ['backstube.phase=build', 'backstube.status=done'],
    });
    await attachManifest(twoPlans);
    await executeAction(splitAction(), mf.deps());

    expect(await decisions()).toHaveLength(2);
    expect(kvGet(mf.db, gateKey())).not.toBe(first);
    expect((await mf.read(mf.id)).state).toBe('blocked');
  });

  test.each(['cancel', 'cancelled'] as const)('cancel holds the issue (%s)', async (how) => {
    await splitting(twoPlans);
    await executeAction(splitAction(), mf.deps());
    const decision = kvGet(mf.db, gateKey()) as string;
    await answer(how);

    await executeAction(splitAction(), mf.deps());

    const issue = await mf.read(mf.id);
    expect(issue.state).toBe('on_hold');
    expect(issue.props?.['backstube.phase']).toBe('build');
    expect(await lastComment()).toContain(decision);
    expect(kvGet(mf.db, gateKey())).toBeUndefined();
  });

  test('approved with commits sets phase merge', async () => {
    await splitting(twoPlans);
    await executeAction(splitAction(), mf.deps());
    await answer('approve');

    await executeAction(splitAction(), mf.deps());

    const issue = await mf.read(mf.id);
    expect(issue.state).toBe('in_progress');
    expect(issue.props).toMatchObject({ 'backstube.phase': 'merge', 'backstube.status': 'done' });
    expect(hasManifest(issue)).toBe(true);
    expect(kvGet(mf.db, gateKey())).toBeUndefined();
    const { snapshot } = await openSnapshot(await mf.as('backstube'));
    expect([...snapshot.issues.values()].filter((s) => s.data.parent === mf.id)).toEqual([]);
  });

  test('an intake split without commits writes the split batch directly', async () => {
    const intake = {
      source: 'intake',
      parts: [
        { key: 'a', title: 'Part a', body: 'Does a. More detail.' },
        { key: 'b', title: 'Part b', body: 'Does b.', depends_on: ['a'] },
      ],
    };
    await splitting(intake, {
      files: {},
      config: { gates: { split: false } },
      splitting: 'intake',
    });

    expect(await executeAction(splitAction(), mf.deps())).toBe(true);

    const issue = await mf.read(mf.id);
    expect(issue).toMatchObject({ state: 'todo' });
    expect(issue.assignee).toBeUndefined();
    expect(issue.props).toMatchObject({ 'backstube.phase': 'close', 'backstube.status': 'done' });
    expect(hasManifest(issue)).toBe(false);
    const { snapshot } = await openSnapshot(await mf.as('backstube'));
    const parts = [...snapshot.issues.values()]
      .map((s) => s.data)
      .filter((i) => i.parent === mf.id)
      .sort((x, y) => (x.rank ?? 0) - (y.rank ?? 0));
    expect(parts.map((p) => p.title)).toEqual(['Part a', 'Part b']);
    expect(parts.map((p) => p.rank)).toEqual([1, 2]);
    expect(parts[1]?.depends_on).toEqual([parts[0]?.id]);
    expect(await decisions()).toEqual([]);
    expect(existsSync(mf.worktree)).toBe(false);
    expect(await mf.git(mf.clone, 'branch', '--list', `backstube/${mf.id}`)).toBe('');
  });

  test('without gates.split the plan gate of the splitting phase asks; without both it goes to merge', async () => {
    await splitting(twoPlans, { config: { gates: { split: false, plan: true } } });
    await executeAction(splitAction(), mf.deps());
    expect(await decisions()).toHaveLength(1);

    await splitting(twoPlans, { config: { gates: { split: false } } });
    await executeAction(splitAction(), mf.deps());
    expect(await decisions()).toEqual([]);
    expect((await mf.read(mf.id)).props?.['backstube.phase']).toBe('merge');
  });

  test('an open question is not asked twice: pending skips, a lost gate key finds it again', async () => {
    await splitting(twoPlans);
    await executeAction(splitAction(), mf.deps());
    const first = kvGet(mf.db, gateKey());

    await executeAction(splitAction(), mf.deps());
    expect(statuses('split').at(-1)).toBe('skipped');

    // Abbruch zwischen Batch und `kvSet`: die Frage steht, die Zuordnung fehlt.
    kvDelete(mf.db, gateKey());
    await executeAction(splitAction(), mf.deps());
    expect(kvGet(mf.db, gateKey())).toBe(first);
    expect(await decisions()).toHaveLength(1);
  });

  test('a manifest that is not JSON is invalid', async () => {
    await splitting(new TextEncoder().encode('{nope'));

    await executeAction(splitAction(), mf.deps());

    expect(await lastComment()).toContain('not valid JSON');
    expect(hasManifest(await mf.read(mf.id))).toBe(false);
  });

  /** Ein Tick ohne Ausführung gegen die Fixture des Splits. */
  async function planOf(d: EngineDeps): Promise<Action[]> {
    const s = await buildSnapshot(d, d.tick);
    return planTick(s, { now: d.now(), cfg: d.cfg, workflows: d.workflows });
  }
  const kinds = (actions: Action[]) => actions.map((a) => a.kind);
});

describe('split.json at a phase start (backstube.md §2.5.5, »Manifest verbrauchen«)', () => {
  test('a phase start removes a stale split.json in the start batch', async () => {
    const id = await heldIssue();
    await addAttachment(await f.b.context(), id, {
      name: 'split.json',
      source: { kind: 'json', text: '{"source":"plans","parts":[]}' },
    });
    await syncNow(await f.b.context(), noSpawn);
    const d = deps();
    const actions = forIssue(await plan(d), id);
    expect(actions).toMatchObject([{ kind: 'start_phase' }]);

    await runAll(actions, d);

    const issue = await seen('backstube', id);
    expect(issue.props?.['backstube.status']).toBe('running');
    expect((issue.attachments ?? []).map((a) => a.name)).not.toContain('split.json');
    expect(f.runtime.spawned).toHaveLength(1);
  });

  test('in the docs merge loop a phase start keeps split.json for the docs job', async () => {
    // Die Schleife startet `integrate` und das Review; ein Workflow mit Reviewer ohne Repo.
    const workflows = new Map(f.deps().workflows);
    const phase = { skills: [], proposal_skills: [], fresh_base: false };
    workflows.set('docsloop', {
      repo: 'none',
      cwd: 'scratch',
      choices: {},
      phases: [
        { name: 'build', role: 'slot', ...phase },
        { name: 'check', role: 'reviewer', ...phase },
        { name: 'merge', role: 'backstube', ...phase },
      ],
    });
    const id = await heldIssue([
      'backstube.workflow=docsloop',
      'backstube.phase=check',
      'backstube.status=done',
    ]);
    await addAttachment(await f.b.context(), id, {
      name: 'split.json',
      source: { kind: 'json', text: '{"source":"plans","parts":[]}' },
    });
    await syncNow(await f.b.context(), noSpawn);
    insertMergeJob(f.db, {
      issue_id: id,
      kind: 'docs',
      repo: 'webapp',
      target: 'default',
      branch: `backstube/${id}`,
      status: 'conflict',
    });
    const d = deps({ workflows });
    const actions = forIssue(await plan(d), id);
    expect(actions).toMatchObject([{ kind: 'start_phase', plan: { phase: { name: 'check' } } }]);

    await runAll(actions, d);

    const issue = await seen('backstube', id);
    expect(issue.props?.['backstube.status']).toBe('running');
    expect((issue.attachments ?? []).map((a) => a.name)).toContain('split.json');
  });
});

describe('errors', () => {
  test('a BackeError is journalled as failed and does not abort executeAction', async () => {
    await expect(
      executeAction({ rule: '3.1', kind: 'hold', issue: 'bck-zzzzz', reason: 'x' }, deps()),
    ).resolves.toBe(false);

    const events = journal().filter((e) => e.action === 'hold');
    expect(events.map((e) => e.status)).toEqual(['started', 'failed']);
    expect(JSON.parse(events[1]?.payload_json ?? '')).toMatchObject({
      error: { code: 'not_found' },
    });
  });
});

describe('resume after a hold in the split flow (backstube.md §2.5.5)', () => {
  let mf: MergeFixture;

  /**
   * Ein Issue in `superpowers` auf Phase `merge`, das `bs-w1` hält, mit einem Doku-Job in der
   * Queue; mit `close` nach einer `close`-Session.
   */
  async function docsMerge(
    opts: {
      close?: boolean;
      script?: NonNullable<Parameters<typeof mergeFixture>[0]>['script'];
    } = {},
  ): Promise<void> {
    mf = await mergeFixture({
      ...(opts.script === undefined ? {} : { script: opts.script }),
      assignee: 'bs-w1',
      state: 'in_progress',
      phase: 'merge',
      props: ['backstube.workflow=superpowers', 'backstube.status=done'],
      files: { 'docs/spec.md': 'spec\n' },
    });
    f = mf;
    mf.order('issue', mf.id);
    updateMergeJob(mf.db, mf.jobId, { kind: 'docs' });
    if (opts.close === true) {
      insertRun(mf.db, {
        issue_id: mf.id,
        phase: 'close',
        slot: 'bs-w1',
        harness: 'fake',
        cwd: mf.worktree,
        handle: 'h-close',
        status: 'done',
        started_at: T1,
        heartbeat_at: T1,
      });
    }
  }

  const runJob = async () => {
    await runMergeJob(mf.job(), mf.jobDeps() as Parameters<typeof runMergeJob>[1]);
  };

  async function planOf(d: EngineDeps): Promise<Action[]> {
    const s = await buildSnapshot(d, d.tick);
    return planTick(s, { now: d.now(), cfg: d.cfg, workflows: d.workflows });
  }

  /** Der Mensch fortsetzt `id`, nachdem seine Arbeitskopie den Hold der Backstube geholt hat. */
  async function humanResume(id: string): Promise<void> {
    await syncNow(await f.as('backstube'), noSpawn);
    const owner = await f.b.context();
    await syncNow(owner, noSpawn);
    await resumeIssue(owner, id);
    await syncNow(owner, noSpawn);
  }

  const lastComment = async (id: string) =>
    (await listIssueComments(await f.as('backstube'), id)).at(-1)?.body.trimEnd();
  /** Alle Kommentare: Merge-Kommentar und Hinweis stehen im selben Batch. */
  const bodies = async (id: string) =>
    (await listIssueComments(await f.as('backstube'), id)).map((c) => c.body.trimEnd());

  /** Der Wartezustand nach dem Split, auf `on_hold` gesetzt: `resume` führt zurück nach `todo`. */
  function expectHeldWaiting(issue: Issue): void {
    expect(issue).toMatchObject({ state: 'on_hold', paused_from: 'todo' });
    expect(issue.assignee).toBeUndefined();
    expect(backstubeView(issue)).toMatchObject({ phase: 'close', status: 'done' });
  }

  test('a docs job without split.json and sub-issues holds from the waiting state; resumed, Rule 2.6 closes it once parts are done', async () => {
    await docsMerge();

    await runJob();

    const held = await mf.read(mf.id);
    expectHeldWaiting(held);
    expect(await bodies(mf.id)).toContain(docsWithoutPartsText(mf.job().new_sha ?? undefined));

    const owner = await mf.b.context();
    await humanResume(mf.id);
    // Ohne Teile wartet es, statt einen Merge-Job auf dem abgeräumten Branch einzustellen.
    expect(forIssue(await planOf(mf.deps()), mf.id)).toEqual([]);
    const waiting = await mf.read(mf.id);
    expect(waiting.state).toBe('todo');
    expect(waiting.assignee).toBeUndefined();

    const part = await mf.issue({ title: 'Part', parent: mf.id });
    await moveIssue(owner, part, { to: 'done', force: true });
    const d = mf.deps();
    const actions = forIssue(await planOf(d), mf.id);
    expect(actions).toMatchObject([{ rule: '2.6', kind: 'close_issue' }]);
    await runAll(actions, d);
    expect((await mf.read(mf.id)).state).toBe('done');
  });

  test('a docs job without sub-issues: phase plan and resume start plan despite the leftover status done, and its plan set is split', async () => {
    await docsMerge();
    await runJob();
    expectHeldWaiting(await mf.read(mf.id));

    // Der Weg aus dem Hinweis: eine Phase vor dem Review setzen, dann fortsetzen.
    await editIssue(await mf.b.context(), mf.id, { props: ['backstube.phase=plan'] });
    await humanResume(mf.id);
    const d = mf.deps();
    const actions = await planOf(d);
    expect(actions).toMatchObject([{ rule: '3.2', kind: 'claim', slot: 'bs-w1' }]);
    await runAll(actions, d);

    expect(f.runtime.spawned.map((x) => x.issue)).toEqual([mf.id]);
    const started = await mf.read(mf.id);
    expect(started).toMatchObject({ state: 'in_progress', assignee: 'bs-w1' });
    // `backstube.status: done` aus dem Wartezustand stört nicht: Der Start-Batch überschreibt es,
    // ohne einen Fehlversuch zu buchen.
    expect(backstubeView(started)).toMatchObject({ phase: 'plan', status: 'running', attempts: 0 });
    expect(listMergeJobs(mf.db, { issues: [mf.id] })).toHaveLength(1);

    // Die `plan`-Session schreibt einen Plansatz: Pläne im Branch, `split.json`, weiter auf `build`.
    await f.runtime.settle();
    const cwd = f.runtime.spawned[0]?.cwd as string;
    for (const key of ['p1', 'p2']) {
      await mkdir(join(cwd, 'docs/plans'), { recursive: true });
      await writeFile(join(cwd, `docs/plans/${key}.md`), `${key}\n`);
    }
    await mf.git(cwd, 'add', '-A');
    await mf.git(cwd, 'commit', '-q', '-m', 'plans');
    const slot = await mf.as('bs-w1');
    const manifest = {
      source: 'plans',
      parts: ['p1', 'p2'].map((key) => ({ key, title: key, plan: `docs/plans/${key}.md` })),
    };
    await addAttachment(slot, mf.id, {
      name: 'split.json',
      source: { kind: 'json', text: JSON.stringify(manifest) },
    });
    await editIssue(slot, mf.id, { props: ['backstube.phase=build', 'backstube.status=done'] });
    await syncNow(slot, noSpawn);

    const ended = mf.deps();
    const closeRun = forIssue(await planOf(ended), mf.id);
    expect(closeRun).toMatchObject([{ rule: '2.2', kind: 'close_run', runStatus: 'done' }]);
    await runAll(closeRun, ended);

    // Der gemergte Doku-Job der Vorrunde hält den Split nicht auf: Regel 3.1 teilt, statt zu bauen.
    expect(forIssue(await planOf(mf.deps()), mf.id)).toMatchObject([
      { rule: '3.1', kind: 'split', workflow: 'superpowers' },
    ]);
  });

  test('a crash between the hold of a docs job and its end: phase plan and resume start plan, the requeued job writes nothing and keeps the fresh worktree', async () => {
    await docsMerge({ script: () => ({ kind: 'hang' }) });
    await runJob();
    expectHeldWaiting(await mf.read(mf.id));
    const count = (await bodies(mf.id)).length;
    // Abbruch zwischen Hold-Batch und Jobende: Der Neustart stellt den Job zurück auf `pending`.
    updateMergeJob(mf.db, mf.jobId, { status: 'pending', step: null });

    await editIssue(await mf.b.context(), mf.id, { props: ['backstube.phase=plan'] });
    await humanResume(mf.id);
    // Die Queue plant den alten Job schon im Tick des Claims, sobald das Issue nicht mehr angehalten
    // ist; steht es beim Start schon geclaimt da, startet er im nächsten Tick.
    for (let tick = 0; tick < 2 && mf.job().status === 'pending'; tick++) {
      const d = mf.deps();
      await runAll(await planOf(d), d);
      await d.jobs.running.get(mf.jobId)?.done;
    }

    expect(mf.job().status).toBe('merged');
    expect(f.runtime.spawned.map((x) => x.issue)).toEqual([mf.id]);
    const started = await mf.read(mf.id);
    expect(started).toMatchObject({ state: 'in_progress', assignee: 'bs-w1' });
    expect(backstubeView(started)).toMatchObject({ phase: 'plan', status: 'running' });
    expect(await bodies(mf.id)).toHaveLength(count);
    expect(existsSync(f.runtime.spawned[0]?.cwd as string)).toBe(true);
  });

  test('a docs job after close with a cancelled part holds from the waiting state; resumed, Rule 2.6 holds until the part is reopened', async () => {
    await docsMerge({ close: true });
    const owner = await mf.b.context();
    const stopped = await mf.issue({ title: 'Stopped', parent: mf.id });
    await moveIssue(owner, stopped, { to: 'cancelled' });
    const reason = closePartStoppedText(stopped, 'cancelled');

    await runJob();

    expectHeldWaiting(await mf.read(mf.id));
    expect(await bodies(mf.id)).toContain(reason);

    // Ein bloßes Fortsetzen hält erneut an, solange der Teil so steht; der Hinweis sagt warum.
    await humanResume(mf.id);
    const d = mf.deps();
    const again = forIssue(await planOf(d), mf.id);
    expect(again).toMatchObject([{ rule: '2.6', kind: 'hold', reason }]);
    await runAll(again, d);
    expectHeldWaiting(await mf.read(mf.id));

    // Der Ausweg aus dem Hinweis: den Teil wieder öffnen und das Issue fortsetzen.
    await reopenIssue(owner, stopped);
    await humanResume(mf.id);
    expect(forIssue(await planOf(mf.deps()), mf.id)).toEqual([]);
    expect((await mf.read(mf.id)).state).toBe('todo');

    await moveIssue(owner, stopped, { to: 'done', force: true });
    const d2 = mf.deps();
    const close = forIssue(await planOf(d2), mf.id);
    expect(close).toMatchObject([{ rule: '2.6', kind: 'close_issue' }]);
    await runAll(close, d2);
    expect((await mf.read(mf.id)).state).toBe('done');
  });

  test('review changes in the docs merge loop: resume alone holds again, phase review and resume restart the review', async () => {
    const workflows = new Map(f.deps().workflows);
    const phase = { skills: [], proposal_skills: [], fresh_base: false };
    workflows.set('docsloop', {
      repo: 'none',
      cwd: 'scratch',
      choices: {},
      phases: [
        { name: 'build', role: 'slot', ...phase },
        { name: 'review', role: 'reviewer', ...phase },
        { name: 'merge', role: 'backstube', ...phase },
      ],
    });
    const id = await heldIssue([
      'backstube.workflow=docsloop',
      'backstube.phase=build',
      'backstube.status=done',
    ]);
    insertMergeJob(f.db, {
      issue_id: id,
      kind: 'docs',
      repo: 'webapp',
      target: 'default',
      branch: `backstube/${id}`,
      status: 'conflict',
    });
    const d = deps({ workflows });
    const reason = docsChangesText('build');
    const hold = forIssue(await plan(d), id);
    expect(hold).toMatchObject([{ rule: '3.1', kind: 'hold', reason }]);
    await runAll(hold, d);

    const owner = await f.b.context();
    await humanResume(id);
    const again = forIssue(await plan(d), id);
    expect(again).toMatchObject([{ rule: '3.1', kind: 'hold', reason }]);
    await runAll(again, d);
    expect((await seen('backstube', id)).state).toBe('on_hold');

    // Der Weg aus dem Hinweis: Phase zurück auf `review`, dann fortsetzen.
    await syncNow(await f.as('backstube'), noSpawn);
    await syncNow(owner, noSpawn);
    await editIssue(owner, id, { props: ['backstube.phase=review'] });
    await humanResume(id);
    expect(forIssue(await plan(deps({ workflows })), id)).toMatchObject([
      { rule: '3.1', kind: 'start_phase', plan: { phase: { name: 'review' } } },
    ]);
  });

  test.each([
    ['waiting', false],
    ['own claim', true],
  ])(
    'Rule 2.6 with a cancelled part (%s): resume alone holds again, reopening the part waits, then closes',
    async (_, claimed) => {
      await addCodeRepo(f, 'webapp');
      const owner = await f.b.context();
      const id = await f.issue({
        title: 'Parent',
        state: 'todo',
        repos: ['webapp'],
        props: ['backstube.workflow=superpowers', 'backstube.phase=close', 'backstube.status=done'],
      });
      const done = await f.issue({ title: 'Done', parent: id });
      await moveIssue(owner, done, { to: 'done', force: true });
      const stopped = await f.issue({ title: 'Stopped', parent: id });
      await moveIssue(owner, stopped, { to: 'cancelled' });
      await syncNow(owner, noSpawn);
      f.order('issue', id);
      if (claimed) await claimIssue(await f.as('backstube'), id, noSpawn, { sync: 'always' });
      const reason = closePartStoppedText(stopped, 'cancelled');
      const from = claimed ? 'in_progress' : 'todo';

      for (let round = 0; round < 2; round++) {
        if (round > 0) await humanResume(id);
        const d = deps();
        const hold = forIssue(await plan(d), id);
        expect(hold).toMatchObject([{ rule: '2.6', kind: 'hold', reason }]);
        await runAll(hold, d);
        expect(await seen('backstube', id)).toMatchObject({ state: 'on_hold', paused_from: from });
        expect(await lastComment(id)).toBe(reason);
      }

      await reopenIssue(owner, stopped);
      await humanResume(id);
      // Ein eigener Claim geht zurück in den Wartezustand (`close_issue`), dann wartet das Issue.
      if (claimed) {
        const d = deps();
        const release = forIssue(await plan(d), id);
        expect(release).toMatchObject([{ rule: '2.6', kind: 'close_issue' }]);
        await runAll(release, d);
      }
      expect(forIssue(await plan(deps()), id)).toEqual([]);
      const waiting = await seen('backstube', id);
      expect(waiting.state).toBe('todo');
      expect(waiting.assignee).toBeUndefined();
      expect(backstubeView(waiting)).toMatchObject({ phase: 'close', status: 'done' });

      await moveIssue(owner, stopped, { to: 'done', force: true });
      await syncNow(owner, noSpawn);
      const d = deps();
      const close = forIssue(await plan(d), id);
      expect(close).toMatchObject([{ rule: '2.6', kind: 'close_issue' }]);
      await runAll(close, d);
      expect((await seen('backstube', id)).state).toBe('done');
    },
  );
});

describe('end of an order (backstube.md §2.3.3)', () => {
  const recording = () => {
    const notices: Notice[] = [];
    return { notices, notify: async (n: Notice) => void notices.push(n) };
  };
  const orderRow = (id: number) => listOrders(f.db).find((o) => o.id === id);

  async function sprintWith(states: string[]): Promise<{ order: number; ids: string[] }> {
    await createSprint(await f.b.context(), { slug: 's1' });
    const ids: string[] = [];
    for (const [n, state] of states.entries()) {
      ids.push(await f.issue({ title: `t${n}`, state, sprints: ['s1'] }));
    }
    await syncNow(await f.b.context(), noSpawn);
    return { order: f.order('sprint', 's1'), ids };
  }

  async function sprintClosed(): Promise<boolean> {
    const { snapshot } = await openSnapshot(await f.as('backstube'));
    return snapshot.sprints.get('s1')?.data.closed === true;
  }

  test('a finished sprint is closed, reported once and done', async () => {
    const { order, ids } = await sprintWith(['done', 'cancelled']);
    const merged = insertMergeJob(f.db, {
      issue_id: ids[0] as string,
      repo: 'webapp',
      target: 'main',
      branch: 'b',
    });
    updateMergeJob(f.db, merged.id, { status: 'merged', new_sha: 'abcdef0123' });
    kvSet(f.db, `stuck_seen:${order}`, 'h');
    const r = recording();
    const reports: OrderReport[] = [];

    const ok = await executeAction(
      { rule: '2.11', kind: 'finish_order', order, scope: ids },
      deps({ notify: r.notify, onReport: (x) => void reports.push(x) }),
    );

    expect(ok).toBe(true);
    expect(await sprintClosed()).toBe(true);
    expect(orderRow(order)).toMatchObject({ state: 'done', ended_at: T1 });
    expect(kvGet(f.db, `stuck_seen:${order}`)).toBeUndefined();
    expect(r.notices).toEqual([
      { event: 'done', rule: '2.11', order, text: expect.stringContaining('Sprint s1') },
    ]);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      order,
      sprint_closed: true,
      repos: [{ repo: 'webapp', issues: [{ issue: ids[0], commit: 'abcdef0123' }] }],
      dropped: [{ issue: ids[1], state: 'cancelled' }],
    });
    expect(statuses('finish_order')).toEqual(['started', 'succeeded']);
    const done = journal().find((e) => e.action === 'finish_order' && e.status === 'succeeded');
    expect(JSON.parse(done?.payload_json ?? '{}')).toMatchObject({ report: { order } });
  });

  test('--no-close leaves the sprint open', async () => {
    await createSprint(await f.b.context(), { slug: 's1' });
    const order = insertOrder(f.db, { kind: 'sprint', ref: 's1', close: 0 }).id;
    const r = recording();
    const reports: OrderReport[] = [];

    await executeAction(
      { rule: '2.11', kind: 'finish_order', order, scope: [] },
      deps({ notify: r.notify, onReport: (x) => void reports.push(x) }),
    );

    expect(await sprintClosed()).toBe(false);
    expect(reports[0]?.sprint_closed).toBe(false);
    expect(orderRow(order)?.state).toBe('done');
  });

  test('a project order closes no sprint and writes no comment', async () => {
    const id = await f.issue({ title: 'p', state: 'done' });
    const order = f.order('project', 'p1');
    await executeAction(
      { rule: '2.11', kind: 'finish_order', order, scope: [id] },
      deps({ notify: recording().notify }),
    );
    expect(orderRow(order)?.state).toBe('done');
    const own = (await listIssueComments(await f.as('backstube'), id)).filter(
      (c) => c.author === 'backstube',
    );
    expect(own).toEqual([]);
  });

  test('an issue order carries the report as a comment by backstube', async () => {
    const id = await f.issue({ title: 'whole', state: 'done' });
    await syncNow(await f.b.context(), noSpawn);
    const order = f.order('issue', id);

    await executeAction(
      { rule: '2.11', kind: 'finish_order', order, scope: [id] },
      deps({ notify: recording().notify }),
    );

    const comments = (await listIssueComments(await f.as('backstube'), id)).filter(
      (c) => c.author === 'backstube',
    );
    expect(comments).toHaveLength(1);
    expect(comments[0]?.author).toBe('backstube');
    expect(comments[0]?.body).toContain(`Issue ${id} is done after`);
  });

  test('a crash after closing the sprint finishes on the next try, reported once', async () => {
    const { order, ids } = await sprintWith(['done']);
    const r = recording();
    const a: Action = { rule: '2.11', kind: 'finish_order', order, scope: ids };
    const crash = (x: Action, p: string) => {
      if (x.kind === 'finish_order' && p === 'sprint_closed') throw new Error('crash');
    };

    await expect(
      executeAction(a, deps({ notify: r.notify, hooks: { crashPoint: crash } })),
    ).rejects.toThrow('crash');
    expect(await sprintClosed()).toBe(true);
    expect(orderRow(order)?.state).toBe('active');
    expect(r.notices).toEqual([]);

    await executeAction(a, deps({ notify: r.notify }));
    expect(orderRow(order)?.state).toBe('done');
    expect(r.notices.map((n) => n.event)).toEqual(['done']);

    await executeAction(a, deps({ notify: r.notify }));
    expect(r.notices).toHaveLength(1);
    expect(statuses('finish_order').at(-1)).toBe('skipped');
  });

  test('a stop between plan and finish wins: no report, no notice, the order stays stopped', async () => {
    const { order, ids } = await sprintWith(['done']);
    const r = recording();
    const reports: OrderReport[] = [];
    const stopMeanwhile = (x: Action, p: string) => {
      if (x.kind === 'finish_order' && p === 'sprint_closed') {
        withdrawOrder(f.db, { kind: 'sprint', ref: 's1' });
      }
    };

    await executeAction(
      { rule: '2.11', kind: 'finish_order', order, scope: ids },
      deps({
        notify: r.notify,
        onReport: (x) => void reports.push(x),
        hooks: { crashPoint: stopMeanwhile },
      }),
    );

    expect(orderRow(order)?.state).toBe('stopped');
    expect(r.notices).toEqual([]);
    expect(reports).toEqual([]);
    expect(statuses('finish_order').at(-1)).toBe('skipped');
  });

  test('a failing notifier does not keep the order open', async () => {
    const { order, ids } = await sprintWith(['done']);
    const ok = await executeAction(
      { rule: '2.11', kind: 'finish_order', order, scope: ids },
      deps({
        notify: async () => {
          throw new Error('down');
        },
      }),
    );
    expect(ok).toBe(true);
    expect(orderRow(order)?.state).toBe('done');
  });

  test('order_stuck sets stuck, remembers the set and notifies only when told', async () => {
    const order = f.order('sprint', 's1');
    const r = recording();
    const hanging = [
      { issue: 'bck-0000a', title: 'Fix it', kind: 'on_hold' as const, reason: 'On hold', on: [] },
    ];

    await executeAction(
      { rule: '2.11', kind: 'order_stuck', order, hanging, seen: ['bck-0000a'], notify: true },
      deps({ notify: r.notify }),
    );
    expect(orderRow(order)?.state).toBe('stuck');
    expect(kvGet(f.db, `stuck_seen:${order}`)).toBe('["bck-0000a"]');
    expect(r.notices).toEqual([
      {
        event: 'stuck',
        rule: '2.11',
        order,
        text: expect.stringContaining('»Fix it« (angehalten)'),
      },
    ]);

    await executeAction(
      { rule: '2.11', kind: 'order_stuck', order, hanging, seen: ['bck-0000a'], notify: false },
      deps({ notify: r.notify }),
    );
    expect(r.notices).toHaveLength(1);
  });

  test('order_active returns a stuck order to active and keeps stuck_seen', async () => {
    const order = f.order('sprint', 's1');
    setOrderState(f.db, order, 'stuck');
    kvSet(f.db, `stuck_seen:${order}`, 'h1');

    await executeAction({ rule: '2.11', kind: 'order_active', order }, deps());

    expect(orderRow(order)?.state).toBe('active');
    expect(kvGet(f.db, `stuck_seen:${order}`)).toBe('h1');
  });
});
