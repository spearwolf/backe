import { join } from 'node:path';
import { tempDir } from '../../test/helpers/backlog.ts';
import { type LoopFixture, loopFixture } from '../../test/helpers/loop.ts';
import { askless } from '../../test/helpers/loop-runtime.ts';
import type { Issue } from '../core/schemas.ts';
import { listIssueComments } from '../services/comments.ts';
import { decideIssue, editIssue, moveIssue, reopenIssue, resumeIssue } from '../services/issues.ts';
import { openSnapshot } from '../services/read.ts';
import { createSprint } from '../services/sprints.ts';
import { syncNow } from '../services/sync.ts';
import type { Action } from './actions.ts';
import {
  questionMootText,
  triageFallbackComment,
  triageGoneComment,
  vetoFollowUpText,
} from './backlog-texts.ts';
import { LoopConfigSchema } from './config.ts';
import {
  getRun,
  insertRun,
  kvGet,
  kvSet,
  listRuns,
  type RunStatus,
  updateRun,
} from './db/tables.ts';
import { type EngineDeps, executeAction } from './execute.ts';
import { readJournal } from './journal.ts';
import type { HarnessRuntime } from './runtime/types.ts';

/** Der Executor der Triage (`backstube.md §2.10.3`): Start, Ende, Eskalation und Veto. */

const noSpawn = { sleep: async () => {}, spawn: () => {} };
const T1 = '2026-06-01T10:00:00.000Z';

let f: LoopFixture;

beforeEach(async () => {
  f = await loopFixture({ slots: ['bs-w1'], script: () => ({ kind: 'hang' }) });
});

afterEach(async () => {
  await f.runtime.settle();
  expect(f.runtime.errors).toEqual([]);
});

function deps(over: Partial<EngineDeps> = {}): EngineDeps {
  return f.deps({ now: () => new Date(T1), ...over });
}

async function pushed<T>(write: Promise<T>): Promise<T> {
  const value = await write;
  await syncNow(await f.b.context(), noSpawn);
  return value;
}

async function seen(id: string): Promise<Issue> {
  await syncNow(await f.as('backstube'), noSpawn);
  const { snapshot } = await openSnapshot(await f.as('backstube'));
  return snapshot.issues.get(id)?.data as Issue;
}

const OPTIONS = [
  { key: 'a', title: 'SQLite', consequence: '' },
  { key: 'b', title: 'Postgres', consequence: '' },
];

/** Das fragende Issue, gehalten von `bs-w1`, und zwei Fragen an die Triage (rueckfragen.md §2.11.4). */
async function bundle(state: Issue['state'] = 'in_progress'): Promise<[string, string, string]> {
  const asker = await f.issue({
    title: 'asker',
    assignee: 'bs-w1',
    state,
    props: ['backstube.workflow=task'],
  });
  const ask = (title: string) =>
    f.issue({
      title,
      body: `${title}\n`,
      assignee: 'bs-triage',
      type: 'decision',
      decision: { options: OPTIONS },
      props: [`backstube.asked_by=${asker}`],
    });
  const q1 = await ask('Which storage?');
  const q2 = await ask('Which name?');
  await syncNow(await f.b.context(), noSpawn);
  return [asker, q1, q2];
}

async function bodyOf(id: string): Promise<string | undefined> {
  await syncNow(await f.as('backstube'), noSpawn);
  const { snapshot } = await openSnapshot(await f.as('backstube'));
  return snapshot.issues.get(id)?.body;
}

const journal = () => readJournal(f.db, { limit: 100 }).events.reverse();

describe('start_triage', () => {
  /** Ein Sprint-Auftrag auf `s1` mit Ziel, darin eine Frage, wahlweise mit fragendem Issue. */
  async function sprintQuestion(withAsker: boolean): Promise<{ asker?: string; q: string }> {
    await createSprint(await f.b.context(), { slug: 's1', body: 'Login stabil.' });
    const asker = withAsker
      ? await f.issue({
          title: 'asker',
          assignee: 'bs-w1',
          state: 'in_progress',
          sprints: ['s1'],
          props: ['backstube.workflow=task'],
        })
      : undefined;
    const q = await f.issue({
      title: 'Which storage?',
      body: 'Which storage?\n',
      assignee: 'bs-triage',
      type: 'decision',
      decision: { options: OPTIONS },
      sprints: ['s1'],
      ...(asker === undefined ? {} : { props: [`backstube.asked_by=${asker}`] }),
    });
    f.order('sprint', 's1');
    await syncNow(await f.b.context(), noSpawn);
    return { q, ...(asker === undefined ? {} : { asker }) };
  }

  test('under a sprint order whose sprint has a goal the prompt names the sprint (backstube.md §2.10.3)', async () => {
    const { asker, q } = await sprintQuestion(true);
    const a: Action = {
      rule: '3.5',
      kind: 'start_triage',
      issue: q,
      questions: [q],
      askedBy: asker,
    };

    expect(await executeAction(a, deps())).toBe(true);

    expect(f.runtime.spawned[0]?.prompt).toBe(
      `Backstube triage. Questions \`${q}\` asked by \`${asker}\`, human \`${f.cfg.human}\`, sprint \`s1\`. Load the skill \`backstube-triage\`.`,
    );
  });

  test('the order of the asking issue decides, not that of the question', async () => {
    await createSprint(await f.b.context(), { slug: 's1', body: 'Login stabil.' });
    // Das fragende Issue läuft unter einem älteren Issue-Auftrag, nur die Frage liegt im Sprint.
    const asker = await f.issue({
      title: 'asker',
      assignee: 'bs-w1',
      state: 'in_progress',
      props: ['backstube.workflow=task'],
    });
    const q = await f.issue({
      title: 'Which storage?',
      body: 'Which storage?\n',
      assignee: 'bs-triage',
      type: 'decision',
      decision: { options: OPTIONS },
      sprints: ['s1'],
      props: [`backstube.asked_by=${asker}`],
    });
    f.order('issue', asker);
    f.order('sprint', 's1');
    await syncNow(await f.b.context(), noSpawn);
    const a: Action = {
      rule: '3.5',
      kind: 'start_triage',
      issue: q,
      questions: [q],
      askedBy: asker,
    };

    expect(await executeAction(a, deps())).toBe(true);

    expect(f.runtime.spawned[0]?.prompt).toBe(
      `Backstube triage. Questions \`${q}\` asked by \`${asker}\`, human \`${f.cfg.human}\`. Load the skill \`backstube-triage\`.`,
    );
  });

  test('a question without an asking issue gets the sprint through its own order', async () => {
    const { q } = await sprintQuestion(false);
    const a: Action = { rule: '3.5', kind: 'start_triage', issue: q, questions: [q] };

    expect(await executeAction(a, deps())).toBe(true);

    expect(f.runtime.spawned[0]?.prompt).toBe(
      `Backstube triage. Questions \`${q}\` asked by none, human \`${f.cfg.human}\`, sprint \`s1\`. Load the skill \`backstube-triage\`.`,
    );
  });

  test('starts as the triage in the working directory of the asking issue, read-only', async () => {
    const [asker, q1, q2] = await bundle();
    const cwd = await tempDir();
    insertRun(f.db, {
      issue_id: asker,
      phase: 'run',
      slot: 'bs-w1',
      harness: 'fake',
      cwd,
      handle: 'h0',
      status: 'waiting',
      started_at: T1,
      heartbeat_at: T1,
    });
    const a: Action = {
      rule: '3.5',
      kind: 'start_triage',
      issue: q1,
      questions: [q1, q2],
      askedBy: asker,
    };

    expect(await executeAction(a, deps())).toBe(true);

    const [spec] = f.runtime.spawned;
    expect(spec).toMatchObject({
      issue: q1,
      phase: 'triage',
      slot: 'bs-triage',
      harness: 'fake',
      cwd,
      mode: 'repo',
      addDirs: [],
      prompt: `Backstube triage. Questions \`${q1}\`, \`${q2}\` asked by \`${asker}\`, human \`${f.cfg.human}\`. Load the skill \`backstube-triage\`.`,
    });
    expect(spec?.env).toMatchObject({ BACKE_USER: 'bs-triage', BACKE_LOOP_PHASE: 'triage' });
    // Die Triage fragt nie per Elicitation (`rueckfragen.md §2.2`).
    expect(spec).not.toHaveProperty('elicitation');
    expect(spec?.env).not.toHaveProperty('BACKE_LOOP_PORT_BASE');
    // Ohne eigenes `allow` liest die Triage überall und schreibt nur über `backe mcp`.
    expect(spec?.allow).toEqual(['read', 'search', 'think', 'fetch', 'execute:git *', 'mcp:*']);
    const run = listRuns(f.db, { issues: [q1] })[0];
    expect(run).toMatchObject({ phase: 'triage', slot: 'bs-triage', status: 'running', cwd });
    expect(run?.handle).not.toBeNull();
  });

  test('triage_harness picks the harness of the session, with the model of that harness', async () => {
    const [asker, q1] = await bundle();
    const cfg = LoopConfigSchema.parse({
      ...f.cfg,
      harnesses: {
        fake: { runtime: 'acp', command: ['fake'], model: 'opus' },
        triager: { runtime: 'acp', command: ['triager'], model: 'kimi' },
      },
      triage_harness: 'triager',
    });
    const a: Action = {
      rule: '3.5',
      kind: 'start_triage',
      issue: q1,
      questions: [q1],
      askedBy: asker,
    };
    await executeAction(a, deps({ cfg }));
    expect(f.runtime.spawned[0]).toMatchObject({ harness: 'triager', model: 'kimi' });
    expect(listRuns(f.db, { issues: [q1] })[0]?.harness).toBe('triager');
  });

  test('without triage_harness the triage runs on the global harness and its model', async () => {
    const [asker, q1] = await bundle();
    const cfg = LoopConfigSchema.parse({
      ...f.cfg,
      harnesses: { fake: { runtime: 'acp', command: ['fake'], model: 'opus' } },
    });
    const a: Action = {
      rule: '3.5',
      kind: 'start_triage',
      issue: q1,
      questions: [q1],
      askedBy: asker,
    };
    await executeAction(a, deps({ cfg }));
    expect(f.runtime.spawned[0]).toMatchObject({ harness: 'fake', model: 'opus' });
  });

  test('on a harness in mode auto the triage stays in mode default, under the allowlist (backstube.md §2.10.3)', async () => {
    const [asker, q1] = await bundle();
    const cfg = LoopConfigSchema.parse({
      ...f.cfg,
      harnesses: { fake: { runtime: 'acp', command: ['fake'], mode: 'auto' } },
    });
    const a: Action = {
      rule: '3.5',
      kind: 'start_triage',
      issue: q1,
      questions: [q1],
      askedBy: asker,
    };
    await executeAction(a, deps({ cfg }));
    const [spec] = f.runtime.spawned;
    expect(spec).toMatchObject({ permissionMode: 'default' });
    expect(spec).not.toHaveProperty('guard');
    expect(spec?.allow).not.toContain('edit');
  });

  test('an own allow of the harness loses its writing kinds for the triage', async () => {
    const [asker, q1] = await bundle();
    const cfg = LoopConfigSchema.parse({
      ...f.cfg,
      harnesses: {
        fake: { runtime: 'acp', command: ['fake'], allow: ['read', 'edit', 'move', 'execute:x'] },
      },
    });
    const a: Action = {
      rule: '3.5',
      kind: 'start_triage',
      issue: q1,
      questions: [q1],
      askedBy: asker,
    };
    await executeAction(a, deps({ cfg }));
    expect(f.runtime.spawned[0]?.allow).toEqual(['read', 'execute:x']);
  });

  test('without a working directory of the asking issue it starts in scratch', async () => {
    const [asker, q1, q2] = await bundle();
    const a: Action = {
      rule: '3.5',
      kind: 'start_triage',
      issue: q1,
      questions: [q1, q2],
      askedBy: asker,
    };
    await executeAction(a, deps());
    expect(f.runtime.spawned[0]).toMatchObject({
      cwd: join(f.paths.scratch, q1),
      mode: 'scratch',
    });
  });

  test('the prompt names only the questions still open; a settled first question starts nothing', async () => {
    const [asker, q1, q2] = await bundle();
    await pushed(decideIssue(await f.b.context(), q2, { choice: ['a'] }));
    const a: Action = {
      rule: '3.5',
      kind: 'start_triage',
      issue: q1,
      questions: [q1, q2],
      askedBy: asker,
    };
    await executeAction(a, deps());
    expect(f.runtime.spawned[0]?.prompt).toContain(`Questions \`${q1}\` asked by`);

    await pushed(decideIssue(await f.b.context(), q1, { choice: ['a'] }));
    await executeAction({ ...a, questions: [q1] }, deps());
    expect(f.runtime.spawned).toHaveLength(1);
    expect(journal().at(-1)).toMatchObject({ action: 'start_triage', status: 'skipped' });
  });

  test('a failing spawn closes the run as failed and counts an attempt of the bundle', async () => {
    const [asker, q1] = await bundle();
    kvSet(f.db, `triage_attempts:${q1}`, '1');
    const broken: HarnessRuntime = {
      ...askless,
      spawn: async () => {
        throw new Error('no agent');
      },
      alive: async () => false,
      kill: async () => {},
      link: () => undefined,
      list: async () => [],
      onExit: () => () => {},
    };
    const a: Action = {
      rule: '3.5',
      kind: 'start_triage',
      issue: q1,
      questions: [q1],
      askedBy: asker,
    };

    expect(await executeAction(a, deps({ runtimes: { acp: broken } }))).toBe(false);

    expect(listRuns(f.db, { issues: [q1] })[0]?.status).toBe('failed');
    expect(kvGet(f.db, `triage_attempts:${q1}`)).toBe('2');
  });
});

describe('end_triage and forget_triage', () => {
  test('a live session is killed, the run closed, the counter set; 0 removes it', async () => {
    const [, q1] = await bundle();
    const handle = await f.runtime.spawn({ run: 'r', issue: q1 } as never);
    const run = insertRun(f.db, {
      issue_id: q1,
      phase: 'triage',
      slot: 'bs-triage',
      harness: 'fake',
      cwd: '/x',
      handle,
      status: 'running',
      started_at: T1,
      heartbeat_at: T1,
    });
    const end: Action = {
      rule: '2.7',
      kind: 'end_triage',
      issue: q1,
      run: run.id,
      handle,
      runStatus: 'stalled',
      attempts: 1,
    };
    await executeAction(end, deps());
    expect(f.runtime.killed).toEqual([handle]);
    expect(listRuns(f.db, { issues: [q1] })[0]?.status).toBe('stalled');
    expect(kvGet(f.db, `triage_attempts:${q1}`)).toBe('1');

    await executeAction({ rule: '2.13', kind: 'forget_triage', issue: q1 }, deps());
    expect(kvGet(f.db, `triage_attempts:${q1}`)).toBeUndefined();
  });
});

describe('escalate_triage', () => {
  test('open questions go to the human unchanged with the reason; settled ones stay', async () => {
    const [asker, q1, q2] = await bundle();
    await pushed(decideIssue(await f.b.context(), q2, { choice: ['a'] }));
    kvSet(f.db, `triage_attempts:${q1}`, '2');
    const a: Action = {
      rule: '2.13',
      kind: 'escalate_triage',
      issue: q1,
      questions: [q1, q2],
      attempts: 2,
    };

    expect(await executeAction(a, deps())).toBe(true);

    expect(await bodyOf(q1)).toBe('Which storage?\n');
    expect(await seen(q1)).toMatchObject({
      type: 'decision',
      decision: { options: OPTIONS },
      assignee: f.cfg.human,
      props: { 'backstube.asked_by': asker, 'backstube.route': 'escalated' },
    });
    const comments = await listIssueComments(await f.as('backstube'), q1);
    expect(comments.map((c) => c.body.trim())).toEqual([triageFallbackComment(2)]);
    expect((await seen(q1)).props).not.toHaveProperty('kind');
    expect(await seen(q2)).toMatchObject({ type: 'decision', assignee: 'bs-triage' });
    expect(kvGet(f.db, `triage_attempts:${q1}`)).toBeUndefined();
  });
});

describe('orphan_question', () => {
  test('a question no triage takes goes to the human unchanged with the reason', async () => {
    const [, q1] = await bundle();
    const a: Action = { rule: '2.13', kind: 'orphan_question', issue: q1, to: 'human' };

    expect(await executeAction(a, deps({ cfg: { ...f.cfg, triage: null } }))).toBe(true);

    expect(await seen(q1)).toMatchObject({
      type: 'decision',
      assignee: f.cfg.human,
      props: { 'backstube.route': 'escalated' },
    });
    expect((await seen(q1)).props).not.toHaveProperty('kind');
    const comments = await listIssueComments(await f.as('backstube'), q1);
    expect(comments.map((c) => c.body.trim())).toEqual([triageGoneComment('bs-triage')]);
  });

  test('a question whose asker is settled is cancelled with the reason', async () => {
    const [asker, q1] = await bundle('done');

    await executeAction(
      { rule: '2.13', kind: 'orphan_question', issue: q1, to: 'cancelled' },
      deps(),
    );

    expect((await seen(q1)).state).toBe('cancelled');
    const comments = await listIssueComments(await f.as('backstube'), q1);
    expect(comments.at(-1)).toMatchObject({ to: 'cancelled' });
    expect(comments.at(-1)?.body.trim()).toBe(questionMootText(asker));
  });

  test('a question the triage takes again writes nothing', async () => {
    const [, q1] = await bundle();

    await executeAction({ rule: '2.13', kind: 'orphan_question', issue: q1, to: 'human' }, deps());

    expect(journal().at(-1)).toMatchObject({ action: 'orphan_question', status: 'skipped' });
    expect(await seen(q1)).toMatchObject({ type: 'decision', assignee: 'bs-triage' });
  });
});

describe('veto', () => {
  /**
   * Die Triage hat `q1` mit `issue.decide` beantwortet (rueckfragen.md §2.11.4); der Mensch öffnet
   * es wieder, die alte Antwort steht danach im Transition-Kommentar (§2.11.2).
   */
  async function vetoed(q1: string): Promise<void> {
    const triage = await f.as('bs-triage');
    await editIssue(triage, q1, { props: ['backstube.route=answered'] });
    await decideIssue(triage, q1, { choice: ['a'], reason: 'ADR-003 names SQLite.' });
    await pushed(reopenIssue(await f.b.context(), q1, { reason: 'Not for this service.' }));
  }

  /**
   * Ein Run des fragenden Issues in `phase` mit `status`; mit `live` hat ein laufender Run eine
   * lebende Session, sonst eine tote. `from` ist der Run, den er fortsetzt.
   */
  async function runRow(
    asker: string,
    phase: string,
    status: RunStatus,
    o: { live?: boolean; from?: string } = {},
  ): Promise<string> {
    const run = insertRun(f.db, {
      issue_id: asker,
      phase,
      slot: 'bs-w1',
      harness: 'fake',
      cwd: f.paths.dir,
      handle: status === 'running' ? 'h-gone' : null,
      status,
      started_at: T1,
      heartbeat_at: T1,
      ...(o.from === undefined ? {} : { resumed_from: o.from }),
    });
    if (status === 'running' && o.live === true) {
      const handle = await f.runtime.spawn({
        run: run.id,
        issue: asker,
        phase,
        slot: 'bs-w1',
        harness: 'fake',
        prompt: '',
        cwd: f.paths.dir,
        mode: 'scratch',
        addDirs: [],
        env: {},
        mcpServers: [],
        allow: [],
      });
      updateRun(f.db, run.id, { handle });
    }
    return run.id;
  }

  /** Die Session `run` hat die Frage `q` gestellt (`backstube.ask`, rueckfragen.md §2.3). */
  async function askedIn(q: string, run: string): Promise<void> {
    const ask = JSON.stringify({ run, field: 'question_1' });
    await pushed(editIssue(await f.b.context(), q, { props: [`backstube.ask:=${ask}`] }));
  }

  /**
   * Wie `runRow`; `backstube.session` nennt den Run, `backstube.phase` steht auf `current`, und
   * die Session hat `asks` gestellt. Eine lebende Session steht auf `backstube.status: running`.
   */
  async function sessionOf(
    asker: string,
    phase: string,
    status: RunStatus,
    o: { current?: string; asks?: string; live?: boolean; from?: string } = {},
  ): Promise<string> {
    const run = await runRow(asker, phase, status, o);
    const running = status === 'running' && o.live === true ? ['backstube.status=running'] : [];
    await pushed(
      editIssue(await f.b.context(), asker, {
        props: [`backstube.phase=${o.current ?? phase}`, `backstube.session=${run}`, ...running],
      }),
    );
    if (o.asks !== undefined) await askedIn(o.asks, run);
    return run;
  }

  const lastVeto = () =>
    JSON.parse(journal().findLast((e) => e.action === 'veto')?.payload_json ?? 'null');

  const vetoes = (asker: string) => JSON.parse(kvGet(f.db, `resume_vetoes:${asker}`) ?? 'null');

  test('a working issue in a running phase goes back to blocked on the decision and waits', async () => {
    const [asker, q1] = await bundle();
    await pushed(editIssue(await f.b.context(), asker, { props: ['backstube.status=running'] }));
    await vetoed(q1);

    expect(
      await executeAction({ rule: '2.10', kind: 'veto', issue: q1, askedBy: asker }, deps()),
    ).toBe(true);

    const q = await seen(q1);
    expect(q).toMatchObject({
      type: 'decision',
      state: 'todo',
      assignee: f.cfg.human,
      props: {
        'backstube.route': 'escalated',
        'backstube.vetoed': true,
        'backstube.asked_by': asker,
      },
    });
    expect(q.answer).toBeUndefined();
    expect(q.props).not.toHaveProperty('kind');
    // Das alte Label liest die Backstube aus dem Transition-Kommentar des Reopens (§2.11.2).
    expect(journal().at(-1)).toMatchObject({
      action: 'veto',
      status: 'succeeded',
      payload_json: JSON.stringify({ vetoed: 'SQLite' }),
    });
    expect(await seen(asker)).toMatchObject({
      state: 'blocked',
      blocked_by: [q1],
      props: { 'backstube.status': 'waiting' },
    });
  });

  test('a blocked working issue gets the decision added to blocked_by', async () => {
    const [asker, q1, q2] = await bundle();
    await pushed(moveIssue(await f.b.context(), asker, { to: 'blocked', blockedBy: [q2] }));
    await vetoed(q1);

    await executeAction({ rule: '2.10', kind: 'veto', issue: q1, askedBy: asker }, deps());

    expect((await seen(asker)).blocked_by?.sort()).toEqual([q1, q2].sort());
  });

  test('a working issue the human put on hold stays there; the veto books only the question', async () => {
    const [asker, q1] = await bundle();
    await pushed(moveIssue(await f.b.context(), asker, { to: 'on_hold' }));
    await vetoed(q1);

    await executeAction({ rule: '2.10', kind: 'veto', issue: q1, askedBy: asker }, deps());

    expect(await seen(q1)).toMatchObject({
      type: 'decision',
      assignee: f.cfg.human,
      props: { 'backstube.vetoed': true, 'backstube.route': 'escalated' },
    });
    expect(await seen(asker)).toMatchObject({ state: 'on_hold', paused_from: 'in_progress' });

    // Setzt der Mensch es fort, solange die Entscheidung offen ist, wartet es auf sie.
    await pushed(resumeIssue(await f.b.context(), asker));
    await executeAction({ rule: '2.10', kind: 'veto', issue: q1, askedBy: asker }, deps());

    expect(await seen(asker)).toMatchObject({ state: 'blocked', blocked_by: [q1] });
    expect(await seen(q1)).toMatchObject({ props: { 'backstube.route': 'escalated' } });
  });

  test('a working issue on hold with a parked session gets the veto for its resume', async () => {
    const [asker, q1] = await bundle();
    await sessionOf(asker, 'run', 'parked', { asks: q1 });
    await pushed(moveIssue(await f.b.context(), asker, { to: 'on_hold' }));
    await vetoed(q1);

    await executeAction({ rule: '2.10', kind: 'veto', issue: q1, askedBy: asker }, deps());

    expect(vetoes(asker)).toEqual([{ id: q1, old: 'SQLite' }]);
    expect((await seen(asker)).state).toBe('on_hold');
  });

  test('a working issue already done is named in the body as follow-up after veto', async () => {
    const [asker, q1] = await bundle('done');
    await sessionOf(asker, 'run', 'parked', { asks: q1 });
    await vetoed(q1);

    await executeAction({ rule: '2.10', kind: 'veto', issue: q1, askedBy: asker }, deps());

    expect(await bodyOf(q1)).toBe(`Which storage?\n\n${vetoFollowUpText(asker)}\n`);
    expect((await seen(asker)).state).toBe('done');
    // Die Antwort löst dort nichts mehr aus: keine Fortsetzung mit Veto-Prompt (rueckfragen.md §2.7).
    expect(vetoes(asker)).toBeNull();
  });

  test.each([
    [[], [{ id: 'Q1', old: 'SQLite' }]],
    [
      [{ id: 'bk-other', old: 'x' }],
      [
        { id: 'bk-other', old: 'x' },
        { id: 'Q1', old: 'SQLite' },
      ],
    ],
    [[{ id: 'Q1', old: 'SQLite' }], [{ id: 'Q1', old: 'SQLite' }]],
  ])(
    'a parked session of the phase gets the veto for its resume (%j → %j)',
    async (before, after) => {
      const [asker, q1] = await bundle();
      const run = await sessionOf(asker, 'run', 'parked', { asks: q1 });
      const ids = (l: { id: string; old: string }[]) =>
        JSON.stringify(l.map((e) => ({ ...e, id: e.id === 'Q1' ? q1 : e.id })));
      if (before.length > 0) kvSet(f.db, `resume_vetoes:${asker}`, ids(before));
      await vetoed(q1);

      await executeAction({ rule: '2.10', kind: 'veto', issue: q1, askedBy: asker }, deps());

      expect(kvGet(f.db, `resume_vetoes:${asker}`)).toBe(ids(after));
      expect(lastVeto()).toEqual({ vetoed: 'SQLite', noted: true });
      expect(f.runtime.parked).toEqual([]);
      expect(getRun(f.db, run)?.status).toBe('parked');
      expect(await seen(asker)).toMatchObject({ state: 'blocked', blocked_by: [q1] });
    },
  );

  test.each([
    ['the phase moved on', 'spec', 'done' as const, { current: 'run' }],
    ['the run of the phase ended', 'run', 'done' as const, {}],
    ['the session is gone', 'run', 'running' as const, {}],
    ['the question has no backstube.ask', 'run', 'parked' as const, { asks: undefined }],
  ])('%s: nothing is parked or noted for a resume', async (_name, phase, status, o) => {
    const [asker, q1] = await bundle();
    const run = await sessionOf(asker, phase, status, { asks: q1, ...o });
    await pushed(editIssue(await f.b.context(), asker, { props: ['backstube.status=running'] }));
    await vetoed(q1);

    await executeAction({ rule: '2.10', kind: 'veto', issue: q1, askedBy: asker }, deps());

    expect(f.runtime.parked).toEqual([]);
    expect(getRun(f.db, run)?.status).toBe(status);
    expect(vetoes(asker)).toBeNull();
    expect(lastVeto()).toEqual({ vetoed: 'SQLite' });
    expect(await seen(asker)).toMatchObject({
      state: 'blocked',
      props: { 'backstube.status': 'waiting' },
    });
  });

  test.each([
    ['an asking session', 'running' as const],
    ['a parked session', 'parked' as const],
  ])(
    '%s that has not received the vetoed answer yet is neither parked nor noted',
    async (_name, status) => {
      const [asker, q1] = await bundle();
      const run = await sessionOf(asker, 'run', status, { asks: q1, live: true });
      if (status === 'running') updateRun(f.db, run, { asking_since: T1 });
      kvSet(f.db, `ask_call:${run}`, JSON.stringify([q1]));
      const owner = await f.b.context();
      await moveIssue(owner, asker, { to: 'blocked', blockedBy: [q1] });
      const waiting = status === 'running' ? 'asking' : 'waiting';
      await pushed(editIssue(owner, asker, { props: [`backstube.status=${waiting}`] }));
      await vetoed(q1);

      await executeAction({ rule: '2.10', kind: 'veto', issue: q1, askedBy: asker }, deps());

      // Die Antwort im Fenster bzw. der Fortsetzungs-Prompt trägt die neue Antwort.
      expect(f.runtime.parked).toEqual([]);
      expect(getRun(f.db, run)?.status).toBe(status);
      expect(vetoes(asker)).toBeNull();
      expect(lastVeto()).toEqual({ vetoed: 'SQLite' });
      expect(await seen(asker)).toMatchObject({
        state: 'blocked',
        blocked_by: [q1],
        props: { 'backstube.status': waiting },
      });
    },
  );

  test('a fresh session of the next phase is neither parked nor noted', async () => {
    const [asker, q1] = await bundle();
    const first = await runRow(asker, 'spec', 'done');
    await askedIn(q1, first);
    const next = await sessionOf(asker, 'run', 'running', { live: true });
    await vetoed(q1);

    await executeAction({ rule: '2.10', kind: 'veto', issue: q1, askedBy: asker }, deps());

    expect(f.runtime.parked).toEqual([]);
    expect(getRun(f.db, next)?.status).toBe('running');
    expect(vetoes(asker)).toBeNull();
    expect(lastVeto()).toEqual({ vetoed: 'SQLite' });
  });

  test('a live continuation of the asking session is parked and noted', async () => {
    const [asker, q1] = await bundle();
    const first = await runRow(asker, 'run', 'parked');
    await askedIn(q1, first);
    const second = await runRow(asker, 'run', 'parked', { from: first });
    const third = await sessionOf(asker, 'run', 'running', { live: true, from: second });
    const handle = getRun(f.db, third)?.handle;
    await vetoed(q1);

    await executeAction({ rule: '2.10', kind: 'veto', issue: q1, askedBy: asker }, deps());

    expect(f.runtime.parked).toEqual([handle]);
    expect(getRun(f.db, third)).toMatchObject({ status: 'parked', ended_at: T1 });
    expect(vetoes(asker)).toEqual([{ id: q1, old: 'SQLite' }]);
    expect(lastVeto()).toEqual({ vetoed: 'SQLite', parked: third, noted: true });
    expect(await seen(asker)).toMatchObject({
      state: 'blocked',
      props: { 'backstube.status': 'waiting' },
    });
  });

  test('a veto on answered without the old answer in the latest transition notes nothing', async () => {
    const [asker, q1] = await bundle();
    await sessionOf(asker, 'run', 'parked', { asks: q1 });
    // Kommentare derselben Sekunde stünden in zufälliger Reihenfolge; nur `Date` ist gefälscht.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-06-01T10:00:00.000Z'));
      await vetoed(q1);
      // Danach noch einmal bewegt: Der jüngste Transition-Kommentar trägt keine Antwort.
      vi.setSystemTime(new Date('2026-06-01T10:01:00.000Z'));
      await pushed(moveIssue(await f.b.context(), q1, { to: 'on_hold', reason: 'Later.' }));
    } finally {
      vi.useRealTimers();
    }

    await executeAction({ rule: '2.10', kind: 'veto', issue: q1, askedBy: asker }, deps());

    expect(vetoes(asker)).toBeNull();
    expect(lastVeto()).toEqual({});
  });

  test('a veto against invalid is noted with the old label "not answered"', async () => {
    const [asker, q1] = await bundle();
    await sessionOf(asker, 'run', 'parked', { asks: q1 });
    const triage = await f.as('bs-triage');
    await editIssue(triage, q1, { props: ['backstube.route=invalid'] });
    await moveIssue(triage, q1, { to: 'rejected', reason: 'Not a question.' });
    await pushed(reopenIssue(await f.b.context(), q1, { reason: 'It is one.' }));

    await executeAction({ rule: '2.10', kind: 'veto', issue: q1, askedBy: asker }, deps());

    expect(vetoes(asker)).toEqual([{ id: q1, old: 'not answered' }]);
    expect(lastVeto()).toEqual({ noted: true });
  });

  test('a question whose route fits its state again books nothing', async () => {
    const [asker, q1] = await bundle();
    await vetoed(q1);
    await pushed(decideIssue(await f.b.context(), q1, { choice: ['b'] }));

    await executeAction({ rule: '2.10', kind: 'veto', issue: q1, askedBy: asker }, deps());

    expect(journal().at(-1)).toMatchObject({ action: 'veto', status: 'skipped' });
    expect((await seen(q1)).props).not.toHaveProperty(['backstube.vetoed']);
  });
});
