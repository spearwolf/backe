import {
  held,
  planConfig,
  planCtx,
  RECENT,
  run,
  STALE,
  snapshot,
  typedDecision,
} from '../../../test/helpers/loop-arbitraries.ts';
import type { Issue } from '../../core/schemas.ts';
import type { Action } from '../actions.ts';
import type { LoopConfig } from '../config.ts';
import type { RunRow } from '../db/tables.ts';
import { planTick } from '../plan.ts';
import type { LoopSnapshot } from '../snapshot.ts';

/**
 * Die Triage im Planer (`backstube.md §2.10.3`, §2.9.3 Punkte 2.1, 2.7, 2.8, 2.10, 2.13, 3.5).
 */

const W = 'bck-0000w';
const V = 'bck-0000v';
const Q1 = 'bck-000q1';
const Q2 = 'bck-000q2';
const Q3 = 'bck-000q3';

function plan(s: LoopSnapshot, cfg: LoopConfig = planConfig()): Action[] {
  return planTick(s, planCtx(cfg)).map(({ expect: _, ...a }) => a as Action);
}

const triageActions = (actions: Action[]) =>
  actions.filter((a) =>
    ['start_triage', 'end_triage', 'escalate_triage', 'forget_triage', 'veto'].includes(a.kind),
  );

/**
 * Eine Frage an die Triage, gestellt von `asker`, angelegt `minute` Minuten nach acht: eine
 * Entscheidung mit der Triage-Identität als Assignee (rueckfragen.md §2.11.4).
 */
function question(id: string, asker: string | undefined, minute = 0, over: Partial<Issue> = {}) {
  return typedDecision(id, {
    assignee: 'bs-triage',
    creator: 'bs-w1',
    created: `2026-06-01T08:${String(minute).padStart(2, '0')}:00.000Z`,
    props: asker === undefined ? {} : { 'backstube.asked_by': asker },
    ...over,
  });
}

/** Das fragende Issue: blockiert auf seinen Fragen, `backstube.status: waiting`. */
const asking = (id: string, questions: string[], over: Partial<Issue> = {}) =>
  held(
    id,
    { status: 'waiting', phase: 'build' },
    { state: 'blocked', blocked_by: questions, ...over },
  );

const triageRun = (first: string, over: Partial<RunRow> = {}): RunRow =>
  run(first, { phase: 'triage', slot: 'bs-triage', ...over });

describe('3.5 triage dispatch', () => {
  test('starts the bundle with the oldest open question, its questions oldest first', () => {
    const s = snapshot({
      issues: [
        asking(W, [Q2, Q3]),
        asking(V, [Q1]),
        question(Q3, W, 5),
        question(Q1, V, 3),
        question(Q2, W, 1),
      ],
    });
    expect(triageActions(plan(s))).toEqual([
      { rule: '3.5', kind: 'start_triage', issue: Q2, questions: [Q2, Q3], askedBy: W },
    ]);
  });

  test('a question without backstube.asked_by is a bundle of its own', () => {
    const s = snapshot({ issues: [question(Q1, undefined, 1), question(Q2, W, 2)] });
    expect(triageActions(plan(s))).toEqual([
      { rule: '3.5', kind: 'start_triage', issue: Q1, questions: [Q1] },
    ]);
  });

  test.each<[string, Partial<Issue>]>([
    ['done', { state: 'done' }],
    ['cancelled', { state: 'cancelled' }],
    ['assigned to the human', { assignee: 'spw' }],
    ['no decision', { type: undefined, decision: undefined }],
  ])('a question that is %s is not open at the triage', (_, over) => {
    const s = snapshot({ issues: [question(Q1, W, 1, over)] });
    expect(triageActions(plan(s))).toEqual([]);
  });

  test('the triage identity holds at most one session: no start while a triage run runs', () => {
    const s = snapshot({
      issues: [question(Q1, W, 1), question(Q2, V, 2)],
      runs: [triageRun(Q1)],
    });
    expect(plan(s).filter((a) => a.kind === 'start_triage')).toEqual([]);
  });

  test('without triage (triage: null) nothing starts', () => {
    const s = snapshot({ issues: [question(Q1, W, 1)] });
    expect(triageActions(plan(s, planConfig({ triage: null })))).toEqual([]);
  });

  test('the emergency brake stops the start: all, or the repo of the asking issue', () => {
    const q = [question(Q1, W, 1), question(Q2, V, 2)];
    const webapp = asking(W, [Q1], { repos: ['webapp'] });
    const other = asking(V, [Q2], { repos: ['docs'] });
    expect(triageActions(plan(snapshot({ issues: [...q], paused: { all: true } })))).toEqual([]);
    const s = snapshot({ issues: [...q, webapp, other], paused: { repos: ['webapp'] } });
    expect(triageActions(plan(s))).toEqual([
      { rule: '3.5', kind: 'start_triage', issue: Q2, questions: [Q2], askedBy: V },
    ]);
  });
});

describe('2.13 triage ended', () => {
  test('a dead run with an open question counts a failed attempt of the bundle', () => {
    const r = triageRun(Q1);
    const s = snapshot({ issues: [question(Q1, W, 1)], runs: [r], live: [] });
    expect(triageActions(plan(s))).toEqual([
      {
        rule: '2.13',
        kind: 'end_triage',
        issue: Q1,
        run: r.id,
        runStatus: 'failed',
        attempts: 1,
      },
    ]);
  });

  test('after limits.attempts failed attempts the remaining questions go to the human', () => {
    const r = triageRun(Q1);
    const s = snapshot({
      issues: [question(Q1, W, 1), question(Q2, W, 2), question(Q3, W, 3, { state: 'done' })],
      runs: [r],
      live: [],
      triageAttempts: { [Q1]: 1 },
    });
    expect(triageActions(plan(s))).toEqual([
      { rule: '2.13', kind: 'end_triage', issue: Q1, run: r.id, runStatus: 'failed', attempts: 2 },
      { rule: '2.13', kind: 'escalate_triage', issue: Q1, questions: [Q1, Q2], attempts: 2 },
    ]);
  });

  test('a bundle at the limit without run is escalated again instead of started', () => {
    const s = snapshot({ issues: [question(Q1, W, 1)], triageAttempts: { [Q1]: 2 } });
    expect(triageActions(plan(s))).toEqual([
      { rule: '2.13', kind: 'escalate_triage', issue: Q1, questions: [Q1], attempts: 2 },
    ]);
  });

  test('a dead run whose bundle has no open question closes as done and forgets the counter', () => {
    const r = triageRun(Q1);
    const s = snapshot({
      issues: [
        question(Q1, W, 1, {
          state: 'done',
          props: { 'backstube.asked_by': W, 'backstube.route': 'answered' },
        }),
      ],
      runs: [r],
      live: [],
      triageAttempts: { [Q1]: 1 },
    });
    expect(triageActions(plan(s))).toEqual([
      { rule: '2.13', kind: 'end_triage', issue: Q1, run: r.id, runStatus: 'done', attempts: 0 },
    ]);
  });

  test('the first question escalated by the triage still names the bundle of its run', () => {
    const r = triageRun(Q1);
    const escalated = question(Q1, W, 1, {
      assignee: 'spw',
      props: { 'backstube.asked_by': W, 'backstube.route': 'escalated' },
    });
    const s = snapshot({ issues: [escalated, question(Q2, W, 2)], runs: [r], live: [] });
    expect(triageActions(plan(s))).toEqual([
      { rule: '2.13', kind: 'end_triage', issue: Q1, run: r.id, runStatus: 'failed', attempts: 1 },
    ]);
  });

  test('a counter of a question no longer open at the triage is forgotten', () => {
    const s = snapshot({
      issues: [question(Q1, W, 1, { state: 'done' })],
      triageAttempts: { [Q1]: 1, [Q2]: 1 },
    });
    expect(triageActions(plan(s))).toEqual([
      { rule: '2.13', kind: 'forget_triage', issue: Q1 },
      { rule: '2.13', kind: 'forget_triage', issue: Q2 },
    ]);
  });
});

describe('2.1, 2.7 and 2.8 for triage runs', () => {
  test('2.1: a live session whose bundle has no open question any more ends', () => {
    const r = triageRun(Q1);
    const s = snapshot({ issues: [question(Q1, W, 1, { state: 'done' })], runs: [r] });
    expect(triageActions(plan(s))).toEqual([
      {
        rule: '2.1',
        kind: 'end_triage',
        issue: Q1,
        run: r.id,
        handle: r.handle,
        runStatus: 'done',
        attempts: 0,
      },
    ]);
  });

  test('a live session with an open question runs on, untouched by the rules of phases', () => {
    const s = snapshot({ issues: [question(Q1, W, 1), asking(W, [Q1])], runs: [triageRun(Q1)] });
    expect(plan(s).filter((a) => 'issue' in a && a.issue === Q1)).toEqual([]);
  });

  test('2.7: after phase_timeout_min the session ends as a failed attempt', () => {
    const r = triageRun(Q1, { started_at: STALE });
    const s = snapshot({ issues: [question(Q1, W, 1)], runs: [r] });
    const cfg = planConfig({ limits: { phase_timeout_min: 60 } });
    expect(triageActions(plan(s, cfg))).toEqual([
      {
        rule: '2.7',
        kind: 'end_triage',
        issue: Q1,
        run: r.id,
        handle: r.handle,
        runStatus: 'stalled',
        attempts: 1,
      },
    ]);
  });

  test.each<[string, Partial<RunRow>]>([
    ['from an earlier instance', { started_at: STALE }],
    ['never spawned', { handle: null, started_at: RECENT }],
  ])('2.8: a run %s closes without an attempt', (_, over) => {
    const r = triageRun(Q1, over);
    const s = snapshot({
      issues: [question(Q1, W, 1)],
      runs: [r],
      live: [],
      triageAttempts: { [Q1]: 1 },
    });
    expect(triageActions(plan(s))).toEqual([
      { rule: '2.8', kind: 'end_triage', issue: Q1, run: r.id, runStatus: 'killed', attempts: 1 },
    ]);
  });

  test('a triage run whose question is gone from the snapshot ends as done', () => {
    const r = triageRun(Q1);
    const s = snapshot({ issues: [], runs: [r], live: [] });
    expect(plan(s).filter((a) => 'issue' in a)).toEqual([
      { rule: '2.13', kind: 'end_triage', issue: Q1, run: r.id, runStatus: 'done', attempts: 0 },
    ]);
  });
});

describe('2.10 veto', () => {
  const answered = (state: Issue['state'], route = 'answered') =>
    question(Q1, W, 1, {
      state,
      props: { 'backstube.asked_by': W, 'backstube.route': route },
    });

  test.each([
    ['answered', 'todo'],
    ['answered', 'backlog'],
    ['invalid', 'todo'],
    ['invalid', 'done'],
  ] as const)('a question with route %s on %s is vetoed', (route, state) => {
    const s = snapshot({ issues: [answered(state, route)] });
    expect(triageActions(plan(s))).toEqual([{ rule: '2.10', kind: 'veto', issue: Q1, askedBy: W }]);
  });

  test.each([
    ['answered', 'done'],
    ['invalid', 'rejected'],
  ] as const)('route %s on %s is no veto', (route, state) => {
    expect(triageActions(plan(snapshot({ issues: [answered(state, route)] })))).toEqual([]);
  });

  /** Eine schon gebuchte Veto-Entscheidung, offen beim Menschen. */
  const vetoedDecision = () =>
    question(Q1, W, 1, {
      assignee: 'spw',
      props: {
        'backstube.asked_by': W,
        'backstube.route': 'escalated',
        'backstube.vetoed': true,
      },
    });

  test('an open vetoed decision whose asker runs again without waiting on it is booked again', () => {
    const s = snapshot({ issues: [vetoedDecision(), held(W, { phase: 'build' })] });
    expect(triageActions(plan(s))).toEqual([{ rule: '2.10', kind: 'veto', issue: Q1, askedBy: W }]);
    // Im selben Tick plant keine Regel mehr etwas für das fragende Issue.
    expect(plan(s).filter((a) => 'issue' in a && a.issue === W)).toEqual([]);
  });

  test.each<[string, Partial<Issue>]>([
    ['on hold', { state: 'on_hold', paused_from: 'in_progress' }],
    ['blocked on it', { state: 'blocked', blocked_by: [Q1] }],
    ['done', { state: 'done' }],
  ])('an open vetoed decision whose asker is %s plans nothing', (_, over) => {
    const s = snapshot({ issues: [vetoedDecision(), held(W, { phase: 'build' }, over)] });
    expect(triageActions(plan(s))).toEqual([]);
  });

  test('an escalated decision reopened by the human is no veto', () => {
    const escalated = question(Q1, W, 1, {
      assignee: 'spw',
      props: { 'backstube.asked_by': W, 'backstube.route': 'escalated' },
    });
    expect(triageActions(plan(snapshot({ issues: [escalated] })))).toEqual([]);
  });
});

describe('2.13 questions no triage takes', () => {
  const kinds = (actions: Action[]) =>
    actions.filter((a) => a.kind === 'orphan_question' || a.kind === 'start_triage');

  test('without a triage an open question goes to the human', () => {
    const s = snapshot({ issues: [asking(W, [Q1]), question(Q1, W, 1)] });
    expect(kinds(plan(s, planConfig({ triage: null })))).toEqual([
      { rule: '2.13', kind: 'orphan_question', issue: Q1, to: 'human' },
    ]);
  });

  test('a question at another identity than the triage goes to the human', () => {
    const s = snapshot({ issues: [asking(W, [Q1]), question(Q1, W, 1)] });
    expect(kinds(plan(s, planConfig({ triage: 'bs-judge' })))).toEqual([
      { rule: '2.13', kind: 'orphan_question', issue: Q1, to: 'human' },
    ]);
  });

  test('a question whose asker is settled is cancelled and starts no triage', () => {
    const s = snapshot({
      issues: [held(W, { phase: 'build' }, { state: 'done' }), question(Q1, W, 1)],
    });
    expect(kinds(plan(s))).toEqual([
      { rule: '2.13', kind: 'orphan_question', issue: Q1, to: 'cancelled' },
    ]);
  });

  test('a question of a running triage run waits for the run, even if its asker is settled', () => {
    const s = snapshot({
      issues: [held(W, { phase: 'build' }, { state: 'cancelled' }), question(Q1, W, 1)],
      runs: [triageRun(Q1, { status: 'running', heartbeat_at: RECENT })],
    });
    expect(plan(s).filter((a) => a.kind === 'orphan_question')).toEqual([]);
  });

  test('decided, escalated or foreign questions are left alone', () => {
    const s = snapshot({
      issues: [
        asking(W, [Q1, Q2]),
        question(Q1, W, 1, {
          props: { 'backstube.asked_by': W, 'backstube.route': 'answered' },
          state: 'done',
        }),
        question(Q2, W, 2, {
          assignee: 'spw',
          props: { 'backstube.asked_by': W, 'backstube.route': 'escalated' },
        }),
        // Ohne `backstube.asked_by` ist es keine Frage eines Workers.
        typedDecision(Q3, { assignee: 'bs-judge' }),
      ],
    });
    expect(
      plan(s, planConfig({ triage: null })).filter((a) => a.kind === 'orphan_question'),
    ).toEqual([]);
  });

  test('a question the worker put to the human directly is no orphan, even after its asker settled', () => {
    const direct = question(Q1, W, 1, { assignee: 'spw' });
    for (const asker of [asking(W, [Q1]), held(W, { phase: 'build' }, { state: 'done' })]) {
      const s = snapshot({ issues: [asker, direct] });
      expect(
        plan(s, planConfig({ triage: null })).filter((a) => a.kind === 'orphan_question'),
      ).toEqual([]);
    }
  });

  test('an approval of the Backstube with backstube.asked_by is no question of a worker', () => {
    const approval = question(Q1, W, 1, { creator: 'backstube', assignee: 'bs-judge' });
    const s = snapshot({ issues: [held(W, { phase: 'build' }, { state: 'done' }), approval] });
    expect(plan(s).filter((a) => a.kind === 'orphan_question')).toEqual([]);
  });
});
