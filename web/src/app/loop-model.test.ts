import type { PropValue } from '@backe/core/schemas.ts';
import type { LoopState } from '@backe/loop/read-model-types.ts';
import type { BacklogSnapshot } from '@backe/store/snapshot.ts';
import { Store } from '../data/store.ts';
import { testConfig, testIssue, testState, tid } from '../test/state.ts';
import { DEP_NODE_LIMIT } from './dep-graph.ts';
import {
  type DecisionNode,
  type DecisionStand,
  type IssueNode,
  type LoopRow,
  loopGraph,
  loopNode,
  loopRows,
  type MergeNode,
  mergeNodeId,
  mergeStepLabel,
  START_ID,
  sortLoopRows,
  triageDecided,
} from './loop-model.ts';

function snapshot(...issues: ReturnType<typeof testIssue>[]): BacklogSnapshot {
  const store = new Store();
  store.load(testState(issues));
  const s = store.toSnapshot();
  store.dispose();
  if (s === undefined) throw new Error('no snapshot');
  return s;
}

function loop(over: Partial<LoopState> = {}): LoopState {
  return {
    instance: { running: true, host: 'h', pid: 1, last_tick: null },
    paused: { all: false, repos: [] },
    shifts: [],
    orders: [],
    triaged: [],
    workflows: { direct: ['spec', 'plan', 'build', 'review', 'integrate'] },
    integrate_targets: {},
    integrate_returns: {},
    issue_workflows: {},
    limits: { review_rounds: 3, integrate_rounds: 5 },
    scope: [],
    slots: [],
    runs: [],
    merges: [],
    rounds: [],
    queues: [],
    attention: [],
    ...over,
  };
}

const run = (issue: string, over: Partial<LoopState['runs'][number]> = {}) => ({
  id: `run-${issue}`,
  issue,
  phase: 'build',
  slot: 'bs-w1',
  harness: null,
  status: 'running' as const,
  started_at: '2026-11-28T10:00:00Z',
  heartbeat_at: '2026-11-28T10:00:05Z',
  ...over,
});

const plain = { activeOnly: false, me: 'spw' };
/** IDs der Knoten im Bild: Issues und Entscheidungen, ohne Start- und Merge-Kreise. */
const ids = (g: ReturnType<typeof loopGraph>) =>
  g.nodes.filter((n) => n.kind === 'issue' || n.kind === 'decision').map((n) => n.id);
const issues = (g: ReturnType<typeof loopGraph>) =>
  g.nodes.filter((n): n is IssueNode => n.kind === 'issue');
const T = tid;

test('the scope shows open issues with edges; settled ones only as prerequisite of an open node', () => {
  const s = snapshot(
    testIssue(1, { state: 'done' }),
    testIssue(2, { state: 'done' }),
    testIssue(3, { depends_on: [T(1)] }),
    testIssue(4, { depends_on: [T(3)], parent: T(5) }),
    testIssue(5),
  );
  const g = loopGraph(s, loop({ scope: [T(1), T(2), T(3), T(4), T(5)] }), plain);
  // Issue 2 ist erledigt und keine Voraussetzung eines offenen Knotens: fällt weg.
  expect(ids(g)).toEqual([T(3), T(4), T(5), T(1)]);
  expect(issues(g).map((n) => n.faded)).toEqual([false, false, false, true]);
  expect(g.edges).toEqual([
    { from: T(1), to: T(3), kind: 'depends_on' },
    { from: T(3), to: T(4), kind: 'depends_on' },
    { from: T(4), to: T(5), kind: 'parent' },
  ]);
  expect(g.more).toBe(0);
});

test('a settled prerequisite of a settled node stays out', () => {
  const s = snapshot(
    testIssue(1, { state: 'done' }),
    testIssue(2, { state: 'done', depends_on: [T(1)] }),
    testIssue(3),
  );
  expect(ids(loopGraph(s, loop({ scope: [T(1), T(2), T(3)] }), plain))).toEqual([T(3)]);
});

test('an order restricts the scope to its issues', () => {
  const s = snapshot(testIssue(1), testIssue(2), testIssue(3));
  const l = loop({
    scope: [T(1), T(2), T(3)],
    orders: [
      { id: 7, kind: 'issue', ref: T(2), state: 'active', open: 1, done: 0, issues: [T(2)] },
    ],
  });
  expect(ids(loopGraph(s, l, { order: 7, activeOnly: false, me: 'spw' }))).toEqual([T(2)]);
  expect(ids(loopGraph(s, l, plain))).toEqual([T(1), T(2), T(3)]);
  expect(ids(loopGraph(s, l, { order: 99, activeOnly: false, me: 'spw' }))).toEqual([]);
});

test('active only keeps issues with a running run and their direct neighbours', () => {
  const s = snapshot(
    testIssue(1),
    testIssue(2, { depends_on: [T(1)] }),
    testIssue(3, { depends_on: [T(2)] }),
    testIssue(4),
  );
  const l = loop({
    scope: [T(1), T(2), T(3), T(4)],
    runs: [run(T(2)), run(T(4), { status: 'done' })],
  });
  const g = loopGraph(s, l, { activeOnly: true, me: 'spw' });
  expect(ids(g)).toEqual([T(1), T(2), T(3)]);
  expect(g.edges).toHaveLength(2);
});

test('a faded prerequisite shows only while its dependent is open', () => {
  const done = testIssue(1, { state: 'done' });
  const withOpen = snapshot(done, testIssue(2, { depends_on: [T(1)] }));
  expect(ids(loopGraph(withOpen, loop({ scope: [T(1), T(2)] }), plain))).toEqual([T(2), T(1)]);
  const settled = snapshot(done, testIssue(2, { state: 'done', depends_on: [T(1)] }));
  expect(ids(loopGraph(settled, loop({ scope: [T(1), T(2)] }), plain))).toEqual([]);
});

test('the stepper marks done phases, the current one with its status, and the rest todo', () => {
  const s = snapshot(
    testIssue(1, {
      props: {
        'backstube.workflow': 'direct',
        'backstube.phase': 'build',
        'backstube.status': 'running',
      },
    }),
    testIssue(2),
    testIssue(3, { props: { 'backstube.workflow': 'unknown', 'backstube.phase': 'x' } }),
  );
  const g = loopGraph(s, loop({ scope: [T(1), T(2), T(3)] }), plain);
  expect(issues(g)[0]?.stepper).toEqual([
    { phase: 'spec', state: 'done', marks: [] },
    { phase: 'plan', state: 'done', marks: [] },
    { phase: 'build', state: 'current', status: 'running', marks: [] },
    { phase: 'review', state: 'todo', marks: [] },
    { phase: 'integrate', state: 'todo', marks: [] },
  ]);
  expect(issues(g)[1]?.stepper).toEqual([]);
  expect(issues(g)[2]?.stepper).toEqual([]);
});

test('the stepper takes the workflow the read model resolved, the property only as fallback', () => {
  const s = snapshot(
    testIssue(1, { props: { 'backstube.phase': 'plan', 'backstube.status': 'waiting' } }),
    testIssue(2, { props: { 'backstube.workflow': 'direct', 'backstube.phase': 'build' } }),
    testIssue(3),
  );
  const l = loop({
    scope: [T(1), T(2), T(3)],
    workflows: { direct: ['spec', 'plan', 'build'], task: ['run'] },
    issue_workflows: { [T(1)]: 'direct', [T(3)]: 'task' },
  });
  const g = loopGraph(s, l, plain);
  expect(issues(g)[0]?.stepper).toEqual([
    { phase: 'spec', state: 'done', marks: [] },
    { phase: 'plan', state: 'current', status: 'waiting', marks: [] },
    { phase: 'build', state: 'todo', marks: [] },
  ]);
  expect(issues(g)[1]?.stepper.map((p) => p.state)).toEqual(['done', 'done', 'current']);
  expect(issues(g)[2]?.stepper).toEqual([{ phase: 'run', state: 'todo', marks: [] }]);
});

/** Läufe wie im Screenshot (backstube.md §2.14): zwei Builds und zwei zurückgewiesene Reviews. */
const screenshotRuns = (issue: string) => {
  const at = (n: number) => new Date(Date.UTC(2026, 10, 28, 9, n * 10)).toISOString();
  const r = (n: number, phase: string, status: 'done' | 'waiting' | 'running') =>
    run(issue, {
      id: `r${n}`,
      phase,
      slot: phase === 'review' ? 'bs-rv' : 'bs-w1',
      status,
      started_at: at(n),
      ...(status === 'running' ? {} : { ended_at: at(n) }),
    });
  return [
    r(1, 'build', 'done'),
    r(2, 'review', 'done'),
    r(3, 'build', 'waiting'),
    r(4, 'build', 'done'),
    r(5, 'review', 'done'),
    r(6, 'build', 'running'),
  ];
};

test('the node of the screenshot case carries the marks per phase and pass 3', () => {
  const s = snapshot(
    testIssue(1, {
      props: {
        'backstube.workflow': 'flow',
        'backstube.phase': 'build',
        'backstube.status': 'running',
      },
    }),
    testIssue(2),
  );
  const l = loop({
    scope: [T(1), T(2)],
    workflows: { flow: ['build', 'review', 'merge'] },
    runs: [...screenshotRuns(T(1)), run(T(2), { id: 'other', started_at: '2026-11-28T09:59:00Z' })],
  });
  const node = loopNode(s, l, T(1), 'spw');
  expect(node.stepper).toEqual([
    { phase: 'build', state: 'current', status: 'running', marks: ['done', 'done', 'running'] },
    { phase: 'review', state: 'todo', marks: ['rejected', 'rejected', 'todo'] },
    { phase: 'merge', state: 'todo', marks: ['todo'] },
  ]);
  expect(node.pass).toEqual({ n: 3, phase: 'build' });

  const [row] = loopRows(s, l, plain).rows;
  expect(row?.pass).toBe(3);
});

test('without runs the stepper falls back to state and has no marks', () => {
  const s = snapshot(
    testIssue(1, {
      props: {
        'backstube.workflow': 'flow',
        'backstube.phase': 'review',
        'backstube.status': 'waiting',
      },
    }),
  );
  const l = loop({ scope: [T(1)], workflows: { flow: ['build', 'review', 'merge'] } });
  const node = loopNode(s, l, T(1), 'spw');
  expect(node.stepper).toEqual([
    { phase: 'build', state: 'done', marks: [] },
    { phase: 'review', state: 'current', status: 'waiting', marks: [] },
    { phase: 'merge', state: 'todo', marks: [] },
  ]);
  expect(node).not.toHaveProperty('pass');
  expect(loopRows(s, l, plain).rows[0]).not.toHaveProperty('pass');
});

test('the round uses review_rounds, in integrate integrate_rounds, and starts at 1', () => {
  const props = (phase: string, round: number) => ({
    'backstube.workflow': 'direct',
    'backstube.phase': phase,
    'backstube.round': round,
  });
  const s = snapshot(
    testIssue(1, { props: props('review', 1) }),
    testIssue(2, { props: props('integrate', 2) }),
    testIssue(3, { props: props('review', 0) }),
  );
  const g = loopGraph(s, loop({ scope: [T(1), T(2), T(3)] }), plain);
  expect(issues(g).map((n) => n.round)).toEqual(['r1/3', 'r2/5', undefined]);
});

test('holder, phase start and marks come from the read model and the issue state', () => {
  const s = snapshot(
    testIssue(1),
    testIssue(2, { state: 'blocked', blocked_by: [T(1)] }),
    testIssue(3),
  );
  const l = loop({
    scope: [T(1), T(2), T(3)],
    slots: [{ handle: 'bs-rv', role: 'reviewer', issue: T(1), phase: 'review' }],
    runs: [run(T(1), { started_at: '2026-11-28T09:00:00Z' })],
    attention: [
      { issue: T(1), kind: 'escalated', reason: 'x' },
      { issue: T(1), kind: 'decision', reason: 'y' },
      { issue: T(3), kind: 'on_hold', reason: 'z' },
    ],
    queues: [
      {
        repo: 'webapp',
        target: 'main',
        paused: false,
        pending: [
          { id: 1, issue: T(9), kind: 'issue' },
          { id: 2, issue: T(3), kind: 'issue' },
        ],
      },
    ],
  });
  const [a, b, c] = issues(loopGraph(s, l, plain));
  expect(a?.holder).toEqual({ handle: 'bs-rv', role: 'reviewer' });
  expect(a?.phaseStartedAt).toBe('2026-11-28T09:00:00Z');
  expect(a?.marks).toEqual([{ kind: 'escalated' }, { kind: 'decision' }]);
  expect(b?.marks).toEqual([{ kind: 'blocked' }]);
  expect(c?.marks).toEqual([{ kind: 'on_hold' }, { kind: 'queued', position: 2, repo: 'webapp' }]);
});

test('a running merge job works on its node: tone, a mark with its step, its start, active only', () => {
  const s = snapshot(testIssue(1), testIssue(2), testIssue(3));
  const job = {
    issue: T(1),
    kind: 'issue' as const,
    step: 'verify',
    base_sha: 'abc1234',
    started_at: '2026-11-28T09:30:00Z',
  };
  const l = loop({
    scope: [T(1), T(2), T(3)],
    queues: [
      {
        repo: 'webapp',
        target: 'main',
        paused: false,
        running: job,
        pending: [{ id: 2, issue: T(2), kind: 'issue' }],
      },
    ],
  });
  const node = loopNode(s, l, T(1), 'spw');
  expect(node.tone).toBe('working');
  expect(node.marks).toEqual([{ kind: 'merging', step: '3/5 verify', repo: 'webapp' }]);
  expect(node.phaseStartedAt).toBe('2026-11-28T09:30:00Z');
  // Ein Job ohne bekannten Schritt und ohne Start arbeitet trotzdem.
  const early = loop({
    scope: [T(1)],
    queues: [
      {
        repo: 'webapp',
        target: 'main',
        paused: false,
        running: { ...job, step: null, started_at: null },
        pending: [],
      },
    ],
  });
  expect(loopNode(s, early, T(1), 'spw').tone).toBe('working');
  expect(loopNode(s, early, T(1), 'spw').marks).toEqual([{ kind: 'merging', repo: 'webapp' }]);
  // »Nur aktiv«: Der Merge ist eine laufende Phase (ui.md §2.18).
  expect(ids(loopGraph(s, l, { activeOnly: true, me: 'spw' }))).toEqual([T(1)]);
});

test('the tone tells working, waiting on the human, the human to act, failed and idle apart', () => {
  const s = snapshot(
    testIssue(1),
    testIssue(2, { assignee: 'spw', props: { kind: 'decision', 'backstube.workflow': 'direct' } }),
    testIssue(3, { state: 'blocked', blocked_by: [T(2)] }),
    testIssue(4, { state: 'on_hold' }),
    testIssue(5, {
      props: {
        'backstube.workflow': 'direct',
        'backstube.phase': 'build',
        'backstube.status': 'failed',
      },
    }),
    testIssue(6),
    testIssue(7, { state: 'done' }),
    testIssue(8, { depends_on: [T(7)] }),
    testIssue(9, { state: 'in_progress', props: { 'backstube.status': 'stalled' } }),
    testIssue(10, {
      state: 'blocked',
      blocked_by: [T(11)],
      props: { 'backstube.phase': 'build', 'backstube.status': 'failed' },
    }),
    testIssue(11, { assignee: 'spw', props: { kind: 'decision' } }),
  );
  const l = loop({
    scope: [T(1), T(2), T(3), T(4), T(5), T(6), T(8), T(9), T(10), T(11)],
    runs: [run(T(1))],
    attention: [
      { issue: T(3), kind: 'decision', reason: 'r', decision: T(2) },
      { issue: T(4), kind: 'on_hold', reason: 'On hold' },
      { issue: T(9), kind: 'stalled', reason: 'The phase stalled' },
      { issue: T(10), kind: 'escalated', reason: 'r', decision: T(11) },
    ],
  });
  const g = loopGraph(s, l, plain);
  const byId = new Map(issues(g).map((n) => [n.id, n]));
  const tone = (n: number) => byId.get(T(n))?.tone;
  expect(tone(1)).toBe('working');
  // Im Graphen ist die Entscheidung ein eigener Knoten; die Schnellansicht nimmt den Ton.
  expect(g.nodes.find((n) => n.id === T(2))).toMatchObject({ kind: 'decision', stand: 'answer' });
  expect(loopNode(s, l, T(2), 'spw').tone).toBe('answer');
  // Eine Entscheidung durchläuft keinen Workflow: kein Stepper, auch mit Property.
  expect(loopNode(s, l, T(2), 'spw').stepper).toEqual([]);
  expect(tone(3)).toBe('waiting');
  expect(byId.get(T(3))?.waitsOn).toEqual([T(2)]);
  expect(tone(4)).toBe('needs_you');
  expect(tone(5)).toBe('failed');
  expect(tone(6)).toBe('idle');
  expect(tone(7)).toBe('settled');
  // Eine hängende Phase startet die Backstube selbst neu oder eskaliert sie: nicht »braucht dich«.
  expect(tone(9)).toBe('stalled');
  // Gescheitert und eskaliert: dran ist der Mensch, nicht mehr die Backstube.
  expect(tone(10)).toBe('waiting');
});

test('in a backlog of version 2 props.kind makes no decision: the node runs its workflow', () => {
  const store = new Store();
  const props = { kind: 'decision', 'backstube.workflow': 'direct' };
  store.load(
    testState([testIssue(1, { assignee: 'spw', props })], { config: testConfig({ version: 2 }) }),
  );
  const s = store.toSnapshot() as BacklogSnapshot;
  store.dispose();
  const l = loop({ scope: [T(1)] });
  const node = loopNode(s, l, T(1), 'spw');
  expect(node.tone).toBe('idle');
  expect(node.stepper.map((p) => p.phase)).toEqual(l.workflows.direct);
});

test('an open decision needs your answer only when it is assigned to you, others stay neutral', () => {
  const s = snapshot(
    testIssue(1, { assignee: 'spw', props: { kind: 'decision' } }),
    testIssue(2, { assignee: 'alice', props: { kind: 'decision' } }),
    testIssue(3, { props: { kind: 'decision' } }),
    testIssue(4, { state: 'blocked', blocked_by: [T(2)] }),
    testIssue(5, { state: 'blocked', blocked_by: [T(1), T(2)] }),
  );
  const l = loop({
    scope: [T(1), T(2), T(3), T(4), T(5)],
    attention: [
      { issue: T(4), kind: 'decision', reason: 'r', decision: T(2) },
      { issue: T(5), kind: 'decision', reason: 'r', decision: T(1) },
      { issue: T(5), kind: 'decision', reason: 'r', decision: T(2) },
    ],
  });
  expect(loopNode(s, l, T(1), 'spw').tone).toBe('answer');
  // Die Entscheidung eines anderen nennt ihren Assignee, ohne Bernstein (backstube.md §2.10.1).
  expect(loopNode(s, l, T(2), 'spw')).toMatchObject({ tone: 'decision', assignee: 'alice' });
  expect(loopNode(s, l, T(3), 'spw').tone).toBe('decision');
  expect(loopNode(s, l, T(3), 'spw')).not.toHaveProperty('assignee');
  // Ohne eigenes Handle ist keine Entscheidung »deine«.
  expect(loopNode(s, l, T(1), null).tone).toBe('decision');
  // »wartet auf deine Antwort« nur mit Entscheidungen an dich, und nur diese.
  expect(loopNode(s, l, T(4), 'spw').tone).toBe('idle');
  expect(loopNode(s, l, T(5), 'spw')).toMatchObject({ tone: 'waiting', waitsOn: [T(1)] });
  // Im Graphen tragen Entscheidungen ihren Stand statt eines Tons.
  const said = (n: ReturnType<typeof loopGraph>['nodes'][number]) =>
    n.kind === 'issue' ? n.tone : n.kind === 'decision' ? n.stand : n.kind;
  expect(loopGraph(s, l, { activeOnly: false, me: 'alice' }).nodes.map(said)).toEqual([
    'other',
    'answer',
    'other',
    'waiting',
    'waiting',
  ]);
});

test('an issue waiting on open questions to the triage says »triage reviewing« with their ids', () => {
  const question = (n: number, over: Partial<ReturnType<typeof testIssue>> = {}) =>
    testIssue(n, {
      assignee: 'bs-triage',
      type: 'decision',
      decision: { options: [] },
      ...over,
    });
  const s = snapshot(
    testIssue(1, { state: 'blocked', blocked_by: [T(2), T(3), T(4), T(7)] }),
    question(2),
    question(3, { state: 'done' }),
    question(4, { assignee: 'spw' }),
    testIssue(5, { state: 'blocked', blocked_by: [T(6)] }),
    question(6, { assignee: 'bs-judge' }),
    testIssue(7, { assignee: 'bs-triage', props: { kind: 'question' } }),
  );
  // Der Slot mit Rolle `triage` nennt die Identität (backstube.md §2.10.3).
  const triageLoop = loop({
    scope: [T(1), T(5)],
    slots: [{ handle: 'bs-triage', role: 'triage' }],
  });
  const first = loopNode(s, triageLoop, T(1), 'spw');
  expect(first.tone).toBe('triage');
  expect(first.waitsOn).toEqual([T(2)]);
  expect(loopNode(s, triageLoop, T(5), 'spw').tone).toBe('idle');
  // Ohne Triage-Slot (`triage: null`) prüft keine Triage, auch nicht unter dem Default-Namen.
  expect(loopNode(s, loop({ scope: [T(1), T(5)] }), T(1), 'spw').tone).toBe('idle');
  const judged = loop({ scope: [T(1), T(5)], slots: [{ handle: 'bs-judge', role: 'triage' }] });
  expect(loopNode(s, judged, T(5), 'spw').tone).toBe('triage');
  expect(loopNode(s, judged, T(5), 'spw').waitsOn).toEqual([T(6)]);
  expect(loopNode(s, judged, T(1), 'spw').tone).toBe('idle');
});

test('decided by the triage: answered or invalid, settled, without veto, last 7 days, newest first, at most 10', () => {
  const NOW = Date.parse('2026-11-28T10:00:00Z');
  const day = 24 * 3600 * 1000;
  const at = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');
  const options = [
    { key: 'a', title: 'A', consequence: '' },
    { key: 'b', title: 'B', consequence: '' },
  ];
  const q = (n: number, ageDays: number, props: Record<string, PropValue>, state = 'done') =>
    testIssue(n, {
      state: state as never,
      created: at(NOW - ageDays * day),
      type: 'decision',
      decision: { options },
      ...(state === 'done' ? { answer: { chosen: 'a', by: 'bs-triage', at: at(NOW) } } : {}),
      props,
    });
  const answered = { 'backstube.route': 'answered' };
  const s = snapshot(
    q(1, 1, answered),
    q(2, 2, { 'backstube.route': 'invalid' }, 'rejected'),
    q(3, 0.5, { ...answered, 'backstube.vetoed': true }),
    q(4, 8, answered),
    q(5, 1, { 'backstube.route': 'escalated' }),
    q(6, 1, answered, 'todo'),
    // Ohne Typ keine Frage, auch nicht mit `props.kind` (rueckfragen.md §2.11.4).
    testIssue(7, { state: 'done', props: { kind: 'question', 'backstube.route': 'answered' } }),
    ...Array.from({ length: 12 }, (_, i) => q(20 + i, 3 + i / 10, answered)),
  );
  const got = triageDecided(s, NOW).map((i) => i.id);
  expect(got.slice(0, 2)).toEqual([T(1), T(2)]);
  expect(got).toHaveLength(10);
  expect(got).not.toContain(T(3));
  expect(got).not.toContain(T(4));
  expect(got).not.toContain(T(5));
  expect(got).not.toContain(T(6));
  expect(got).not.toContain(T(7));
  expect(got.slice(2)).toEqual(Array.from({ length: 8 }, (_, i) => T(20 + i)));
});

test('an issue hanging at the allowlist needs the human and carries the mark', () => {
  const s = snapshot(testIssue(1, { props: { 'backstube.status': 'failed' } }));
  const l = loop({
    scope: [T(1)],
    attention: [{ issue: T(1), kind: 'allowlist', reason: 'r', commands: ['npm test'] }],
  });
  const [n] = issues(loopGraph(s, l, plain));
  expect(n?.tone).toBe('needs_you');
  expect(n?.marks).toEqual([{ kind: 'allowlist' }]);
});

test('a split issue carries the progress of its children', () => {
  const kids = Array.from({ length: 8 }, (_, i) =>
    testIssue(10 + i, { parent: T(1), state: i < 3 ? 'done' : 'todo' }),
  );
  const s = snapshot(testIssue(1), ...kids);
  const g = loopGraph(s, loop({ scope: [T(1)] }), plain);
  expect(issues(g)[0]?.progress).toEqual({ done: 3, total: 8 });
  expect(issues(g)[0]?.faded).toBe(false);
});

test('a scope id missing from the store becomes a node with just its id', () => {
  const s = snapshot(testIssue(1));
  const g = loopGraph(s, loop({ scope: [T(99), T(1)] }), plain);
  expect(issues(g)[0]).toEqual({
    kind: 'issue',
    id: T(99),
    tone: 'idle',
    faded: false,
    context: false,
    stepper: [],
    marks: [],
  });
});

test('beyond the node limit the rest goes into the collector', () => {
  const issues = Array.from({ length: DEP_NODE_LIMIT + 5 }, (_, i) => testIssue(i + 1));
  const s = snapshot(...issues);
  const scope = issues.map((i) => i.id);
  const g = loopGraph(s, loop({ scope }), plain);
  expect(g.nodes).toHaveLength(DEP_NODE_LIMIT);
  expect(g.more).toBe(5);
  expect(loopRows(s, loop({ scope }), plain).more).toBe(5);
});

test('the list has the same issues as the graph, with and without filters', () => {
  const s = snapshot(
    testIssue(1, { state: 'done' }),
    testIssue(2, { depends_on: [T(1)] }),
    testIssue(3),
    testIssue(4, { state: 'done' }),
  );
  const l = loop({
    scope: [T(1), T(2), T(3), T(4)],
    runs: [run(T(2))],
    orders: [
      { id: 1, kind: 'sprint', ref: 's', state: 'active', open: 1, done: 1, issues: [T(2), T(3)] },
    ],
  });
  for (const opts of [
    plain,
    { activeOnly: true, me: 'spw' },
    { order: 1, activeOnly: false, me: 'spw' },
    { order: 1, activeOnly: true, me: 'spw' },
  ]) {
    expect(loopRows(s, l, opts).rows.map((r) => r.id)).toEqual(ids(loopGraph(s, l, opts)));
  }
});

test('rows carry phase, status, slot and round; sorting handles every column', () => {
  const props = (phase: string, status: string, round: number) => ({
    'backstube.workflow': 'direct',
    'backstube.phase': phase,
    'backstube.status': status,
    'backstube.round': round,
  });
  const s = snapshot(
    testIssue(1, { title: 'Charlie', props: props('review', 'waiting', 2) }),
    testIssue(2, { title: 'Alpha', props: props('build', 'running', 1) }),
    testIssue(3, { title: 'Bravo' }),
  );
  const l = loop({
    scope: [T(1), T(2), T(3)],
    slots: [
      { handle: 'bs-w2', role: 'slot', issue: T(1) },
      { handle: 'bs-w1', role: 'slot', issue: T(2) },
    ],
  });
  const { rows } = loopRows(s, l, plain);
  expect(rows[0]).toMatchObject({
    id: T(1),
    phase: 'review',
    status: 'waiting',
    slot: 'bs-w2',
    round: 'r2/3',
    roundNumber: 2,
  });
  const order = (key: Parameters<typeof sortLoopRows>[1], dir: 'asc' | 'desc') =>
    sortLoopRows(rows, key, dir).map((r: LoopRow) => r.id);
  expect(order('id', 'desc')).toEqual([T(3), T(2), T(1)]);
  expect(order('title', 'asc')).toEqual([T(2), T(3), T(1)]);
  expect(order('phase', 'asc')).toEqual([T(2), T(1), T(3)]);
  expect(order('status', 'asc')).toEqual([T(2), T(1), T(3)]);
  expect(order('slot', 'asc')).toEqual([T(2), T(1), T(3)]);
  expect(order('round', 'asc')).toEqual([T(2), T(1), T(3)]);
  // Zeilen ohne Wert bleiben auch absteigend hinten.
  expect(order('round', 'desc')).toEqual([T(1), T(2), T(3)]);
  expect(rows.map((r) => r.id)).toEqual([T(1), T(2), T(3)]);
});

test('merge step labels count from 1 of 6', () => {
  expect(mergeStepLabel('verify')).toBe('3/5 verify');
  expect(mergeStepLabel('base')).toBe('1/5 base');
  expect(mergeStepLabel(null)).toBeUndefined();
  expect(mergeStepLabel('bogus')).toBeUndefined();
});

test('typed decisions count as decisions, typed questions to the triage wait on it', () => {
  const typed = { type: 'decision' as const, decision: { options: [] } };
  const s = snapshot(
    testIssue(1, { assignee: 'spw', ...typed }),
    testIssue(2, { assignee: 'alice', ...typed }),
    testIssue(3, { state: 'blocked', blocked_by: [T(4)] }),
    testIssue(4, { assignee: 'bs-triage', ...typed }),
  );
  const l = loop({
    scope: [T(1), T(2), T(3), T(4)],
    slots: [{ handle: 'bs-triage', role: 'triage' }],
  });
  expect(loopNode(s, l, T(1), 'spw').tone).toBe('answer');
  expect(loopNode(s, l, T(2), 'spw')).toMatchObject({ tone: 'decision', assignee: 'alice' });
  expect(loopNode(s, l, T(3), 'spw')).toMatchObject({ tone: 'triage', waitsOn: [T(4)] });
  expect(loopNode(s, l, T(4), 'spw').tone).toBe('idle');
});

/** Zeitpunkt `n` Minuten nach dem Start der Schicht. */
const at = (n: number) => new Date(Date.UTC(2026, 11, 10, 10, n)).toISOString();
const shift = (...issues: { id: string; settled_at?: string }[]) => ({
  id: 'u1',
  started_at: at(0),
  issues: issues.map((i) => ({ seen_at: at(0), ...i })),
});
const seqs = (g: ReturnType<typeof loopGraph>) => issues(g).map((n) => [n.id, n.settled?.seq]);

test('a settled member stays in the graph, numbered by settled_at', () => {
  const s = snapshot(
    testIssue(1, { state: 'done' }),
    testIssue(2, { state: 'done' }),
    testIssue(3),
  );
  const l = loop({
    scope: [T(3)],
    shift: shift({ id: T(1), settled_at: at(2) }, { id: T(2), settled_at: at(1) }, { id: T(3) }),
  });
  const g = loopGraph(s, l, plain);
  expect(seqs(g)).toEqual([
    [T(3), undefined],
    [T(1), 2],
    [T(2), 1],
  ]);
  expect(issues(g)[1]).toMatchObject({
    faded: true,
    context: false,
    tone: 'settled',
    settled: { state: 'done', at: at(2), seq: 2 },
  });
  expect(issues(g)[0]?.settled).toBeUndefined();
});

test('equal settled_at breaks the tie by id', () => {
  const s = snapshot(testIssue(1, { state: 'done' }), testIssue(2, { state: 'done' }));
  const l = loop({
    shift: shift({ id: T(2), settled_at: at(1) }, { id: T(1), settled_at: at(1) }),
  });
  expect(seqs(loopGraph(s, l, plain))).toEqual([
    [T(1), 1],
    [T(2), 2],
  ]);
});

test('a settled decision member has a time but no number', () => {
  const s = snapshot(
    testIssue(1, { state: 'done', type: 'decision', decision: { options: [] } }),
    testIssue(2, { state: 'done' }),
  );
  const l = loop({
    shift: shift({ id: T(1), settled_at: at(1) }, { id: T(2), settled_at: at(2) }),
  });
  const g = loopGraph(s, l, plain);
  expect(issues(g).map((n) => [n.id, n.settled])).toEqual([
    [T(2), { state: 'done', at: at(2), seq: 1 }],
  ]);
  expect(g.nodes.find((n) => n.id === T(1))).toMatchObject({ kind: 'decision', at: at(1) });
  expect(loopRows(s, l, plain).rows.map((r) => [r.id, r.settledAt, r.seq])).toEqual([
    [T(2), at(2), 1],
    [T(1), at(1), undefined],
  ]);
});

test('a settled member without settled_at counts as the newest settled, without number and time', () => {
  const s = snapshot(testIssue(1, { state: 'done' }), testIssue(2, { state: 'cancelled' }));
  const l = loop({ shift: shift({ id: T(1), settled_at: at(1) }, { id: T(2) }) });
  const g = loopGraph(s, l, plain);
  // Gerade erst erledigt, die Zeit kommt mit dem nächsten Tick: Es steht vor den erledigten mit Zeit.
  expect(issues(g).map((n) => [n.id, n.settled, n.context])).toEqual([
    [T(2), { state: 'cancelled' }, false],
    [T(1), { state: 'done', at: at(1), seq: 1 }, false],
  ]);
});

test('settled members without settled_at come first by id, then the others newest first', () => {
  const s = snapshot(...[1, 2, 3, 4].map((n) => testIssue(n, { state: 'done' })));
  const l = loop({
    shift: shift(
      { id: T(3), settled_at: at(1) },
      { id: T(4) },
      { id: T(1), settled_at: at(2) },
      { id: T(2) },
    ),
  });
  expect(ids(loopGraph(s, l, plain))).toEqual([T(2), T(4), T(1), T(3)]);
});

test('a member missing from the store is a node with only its id', () => {
  const s = snapshot(testIssue(1));
  // Ohne State im Store ist es nicht erledigt, auch wenn die Mitgliedschaft eine Zeit trägt.
  const l = loop({ shift: shift({ id: T(99), settled_at: at(1) }, { id: T(1) }) });
  const g = loopGraph(s, l, plain);
  expect(ids(g)).toEqual([T(99), T(1)]);
  expect(issues(g)[0]).toEqual({
    kind: 'issue',
    id: T(99),
    tone: 'idle',
    faded: false,
    context: false,
    stepper: [],
    marks: [],
  });
});

test('a settled prerequisite of a settled member stays as context without number', () => {
  const s = snapshot(
    testIssue(1, { state: 'done' }),
    testIssue(2, { state: 'done', depends_on: [T(1)] }),
    testIssue(3),
  );
  const l = loop({ scope: [T(3)], shift: shift({ id: T(2), settled_at: at(1) }, { id: T(3) }) });
  const g = loopGraph(s, l, plain);
  expect(issues(g).map((n) => [n.id, n.context, n.settled])).toEqual([
    [T(3), false, undefined],
    [T(2), false, { state: 'done', at: at(1), seq: 1 }],
    [T(1), true, { state: 'done' }],
  ]);
  // Issue 2 hat seine Voraussetzung im Bild, der Kontextknoten selbst bekommt keine Startkante.
  expect(g.edges).toEqual([
    { from: T(1), to: T(2), kind: 'depends_on' },
    { from: START_ID, to: T(3), kind: 'start' },
  ]);
});

test('default view adds open scope issues that are not members yet; pinned shows members only', () => {
  const s = snapshot(testIssue(1), testIssue(2), testIssue(3, { state: 'done' }));
  const l = loop({ scope: [T(1), T(2), T(3)], shift: shift({ id: T(1) }) });
  // Erledigt und kein Mitglied: Issue 3 bleibt draußen.
  expect(ids(loopGraph(s, l, plain))).toEqual([T(1), T(2)]);
  expect(ids(loopGraph(s, l, { ...plain, pinned: true }))).toEqual([T(1)]);
  expect(loopRows(s, l, { ...plain, pinned: true }).rows.map((r) => r.id)).toEqual([T(1)]);
});

test('without a shift the graph is the open scope as before', () => {
  const s = snapshot(
    testIssue(1, { state: 'done' }),
    testIssue(2, { depends_on: [T(1)] }),
    testIssue(3, { state: 'done' }),
  );
  const g = loopGraph(s, loop({ scope: [T(1), T(2), T(3)] }), plain);
  expect(issues(g).map((n) => [n.id, n.faded, n.context, n.settled])).toEqual([
    [T(2), false, false, undefined],
    [T(1), true, true, { state: 'done' }],
  ]);
});

test('over the limit the oldest settled members go to the collective node', () => {
  const total = DEP_NODE_LIMIT + 5;
  const issues = Array.from({ length: total }, (_, i) =>
    testIssue(i + 1, i < 10 ? {} : { state: 'done' }),
  );
  const s = snapshot(...issues);
  // Issue 11 ist eben erledigt und hat noch kein `settled_at`: Es zählt als neuestes, nicht als
  // ältestes, und fällt darum nicht in den Sammelknoten.
  const members = issues.map((issue, i) =>
    i <= 10 ? { id: issue.id } : { id: issue.id, settled_at: at(i) },
  );
  const l = loop({ scope: issues.slice(0, 10).map((i) => i.id), shift: shift(...members) });
  const g = loopGraph(s, l, plain);
  expect(ids(g)).toHaveLength(DEP_NODE_LIMIT);
  expect(g.more).toBe(5);
  expect(ids(g).slice(0, 12)).toEqual([...issues.slice(0, 10).map((i) => i.id), T(11), T(total)]);
  // Die fünf ältesten erledigten mit Zeit (Issues 12 bis 16) fehlen.
  const shown = new Set(ids(g));
  expect(issues.filter((i) => !shown.has(i.id)).map((i) => i.id)).toEqual(
    [12, 13, 14, 15, 16].map(T),
  );
  expect(loopRows(s, l, plain).more).toBe(5);
});

test('the order filter intersects with the members', () => {
  const s = snapshot(
    testIssue(1, { state: 'done' }),
    testIssue(2, { state: 'done' }),
    testIssue(3),
    testIssue(4),
  );
  const l = loop({
    scope: [T(3), T(4)],
    shift: shift({ id: T(1), settled_at: at(1) }, { id: T(2), settled_at: at(2) }, { id: T(3) }),
    orders: [
      { id: 7, kind: 'sprint', ref: 's', state: 'active', open: 1, done: 1, issues: [T(2), T(4)] },
    ],
  });
  const g = loopGraph(s, l, { ...plain, order: 7 });
  // Die Nummer zählt über die ganze Schicht, nicht nur über den Auftrag.
  expect(seqs(g)).toEqual([
    [T(4), undefined],
    [T(2), 2],
  ]);
});

test('rows carry settledAt and seq; sorting by settled puts open rows last', () => {
  const s = snapshot(
    testIssue(1, { state: 'done' }),
    testIssue(2, { state: 'done' }),
    testIssue(3),
  );
  const l = loop({
    scope: [T(3)],
    shift: shift({ id: T(1), settled_at: at(2) }, { id: T(2), settled_at: at(1) }, { id: T(3) }),
  });
  const { rows } = loopRows(s, l, plain);
  expect(rows.map((r) => [r.id, r.settledAt, r.seq])).toEqual([
    [T(3), undefined, undefined],
    [T(1), at(2), 2],
    [T(2), at(1), 1],
  ]);
  expect(sortLoopRows(rows, 'settled', 'asc').map((r) => r.id)).toEqual([T(2), T(1), T(3)]);
  expect(sortLoopRows(rows, 'settled', 'desc').map((r) => r.id)).toEqual([T(1), T(2), T(3)]);
});

test('a settled row carries its outcome instead of a leftover status and sorts by it', () => {
  const status = (value: string) => ({ props: { 'backstube.status': value } });
  const s = snapshot(
    testIssue(1, { state: 'cancelled', ...status('running') }),
    testIssue(2, status('failed')),
    testIssue(3, status('running')),
    testIssue(4),
  );
  const l = loop({
    scope: [T(2), T(3), T(4)],
    shift: shift({ id: T(1), settled_at: at(1) }, { id: T(2) }, { id: T(3) }, { id: T(4) }),
  });
  const { rows } = loopRows(s, l, plain);
  const settled = rows.find((r) => r.id === T(1));
  expect(settled).toMatchObject({ outcome: 'cancelled' });
  expect(settled).not.toHaveProperty('status');
  // Die Liste zeigt »abgebrochen«, nicht »läuft«: erledigte Zeilen stehen hinter jedem Status.
  expect(sortLoopRows(rows, 'status', 'asc').map((r) => r.id)).toEqual([T(3), T(2), T(1), T(4)]);
  expect(sortLoopRows(rows, 'status', 'desc').map((r) => r.id)).toEqual([T(1), T(2), T(3), T(4)]);
});

test('settled rows sort by the outcome they show, then by id', () => {
  const s = snapshot(
    testIssue(1, { state: 'done' }),
    testIssue(2, { state: 'rejected' }),
    testIssue(3, { state: 'done' }),
    testIssue(4, { state: 'cancelled' }),
  );
  const l = loop({
    scope: [],
    shift: shift(...[1, 2, 3, 4].map((n) => ({ id: T(n), settled_at: at(n) }))),
  });
  const { rows } = loopRows(s, l, plain);
  expect(sortLoopRows(rows, 'status', 'asc').map((r) => r.id)).toEqual([T(1), T(3), T(4), T(2)]);
});

test('a question assigned to the triage has no stepper and no phase in its row', () => {
  const s = snapshot(
    testIssue(1, {
      type: 'decision',
      assignee: 'bs-triage',
      props: { 'backstube.workflow': 'flow', 'backstube.phase': 'build' },
    }),
  );
  const l = loop({
    scope: [T(1)],
    workflows: { flow: ['build', 'review', 'merge'] },
    issue_workflows: { [T(1)]: 'flow' },
    slots: [{ handle: 'bs-triage', role: 'triage' }],
  });
  expect(loopNode(s, l, T(1), 'spw').stepper).toEqual([]);
  expect(loopRows(s, l, plain).rows[0]).not.toHaveProperty('phase');
});

test('a row names the pass only where its phase is the phase of that pass', () => {
  const props = (phase: string) => ({
    props: { 'backstube.workflow': 'flow', 'backstube.phase': phase, 'backstube.status': 'done' },
  });
  const s = snapshot(testIssue(1, props('build')), testIssue(2, props('review')));
  const ended = (issue: string, n: number, phase: string) =>
    run(issue, {
      id: `${issue}-${n}`,
      phase,
      status: 'done',
      started_at: `2026-11-28T09:0${n}:00Z`,
      ended_at: `2026-11-28T09:0${n}:30Z`,
    });
  const l = loop({
    scope: [T(1), T(2)],
    workflows: { flow: ['build', 'review', 'merge'] },
    runs: [
      // Das Review hat zurückgewiesen, der nächste Build wartet auf einen Slot.
      ended(T(1), 1, 'build'),
      ended(T(1), 2, 'review'),
      // Die Phase steht auf `review`, der Build läuft aber noch.
      run(T(2), { id: 'live', started_at: '2026-11-28T09:05:00Z' }),
    ],
  });
  expect(loopNode(s, l, T(1), 'spw').pass).toEqual({ n: 2, phase: 'build' });
  expect(loopNode(s, l, T(2), 'spw').pass).toEqual({ n: 1, phase: 'build' });
  const { rows } = loopRows(s, l, plain);
  expect(rows.map((r) => [r.id, r.phase, r.pass])).toEqual([
    [T(1), 'build', 2],
    [T(2), 'review', undefined],
  ]);
});

test('a settled legacy decision member in a version 1 backlog has a time but no number', () => {
  const s = snapshot(
    testIssue(1, { state: 'done', props: { kind: 'decision' } }),
    testIssue(2, { state: 'done' }),
  );
  const l = loop({
    shift: shift({ id: T(1), settled_at: at(1) }, { id: T(2), settled_at: at(2) }),
  });
  const g = loopGraph(s, l, plain);
  expect(issues(g).map((n) => [n.id, n.settled])).toEqual([
    [T(2), { state: 'done', at: at(2), seq: 1 }],
  ]);
  expect(g.nodes.find((n) => n.id === T(1))).toMatchObject({ kind: 'decision', at: at(1) });
  expect(loopRows(s, l, plain).rows.map((r) => [r.id, r.settledAt, r.seq])).toEqual([
    [T(2), at(2), 1],
    [T(1), at(1), undefined],
  ]);
});

test('under an order filter a settled member outside the order is context of a node in view', () => {
  const s = snapshot(testIssue(1, { state: 'done' }), testIssue(2, { depends_on: [T(1)] }));
  const l = loop({
    scope: [T(2)],
    shift: shift({ id: T(1), settled_at: at(1) }, { id: T(2) }),
    orders: [
      { id: 7, kind: 'issue', ref: T(2), state: 'active', open: 1, done: 0, issues: [T(2)] },
    ],
  });
  const g = loopGraph(s, l, { ...plain, order: 7 });
  expect(issues(g).map((n) => [n.id, n.context, n.settled])).toEqual([
    [T(2), false, undefined],
    [T(1), true, { state: 'done' }],
  ]);
  expect(g.edges).toEqual([{ from: T(1), to: T(2), kind: 'depends_on' }]);
});

test('active only with a shift keeps settled members only as neighbours of an active node', () => {
  const s = snapshot(
    testIssue(1, { state: 'done' }),
    testIssue(2, { depends_on: [T(1)] }),
    testIssue(3, { state: 'done' }),
    testIssue(4),
  );
  const l = loop({
    scope: [T(2), T(4)],
    shift: shift(
      { id: T(1), settled_at: at(1) },
      { id: T(2) },
      { id: T(3), settled_at: at(2) },
      { id: T(4) },
    ),
    runs: [run(T(2))],
  });
  const g = loopGraph(s, l, { ...plain, activeOnly: true });
  expect(seqs(g)).toEqual([
    [T(2), undefined],
    [T(1), 1],
  ]);
});

/** Ein Merge-Job des Lesemodells (backstube.md §2.14). */
const job = (
  issue: string,
  over: Partial<LoopState['merges'][number]> = {},
): LoopState['merges'][number] => ({
  id: 1,
  issue,
  kind: 'issue',
  repo: 'webapp',
  target: 'main',
  status: 'pending',
  created_at: at(1),
  updated_at: at(2),
  ...over,
});

test('the start node points at every node without a prerequisite in view', () => {
  const s = snapshot(
    testIssue(1),
    testIssue(2, { depends_on: [T(1)] }),
    testIssue(3),
    testIssue(4, { assignee: 'spw', type: 'decision', decision: { options: [] } }),
    testIssue(5, { state: 'blocked', blocked_by: [T(4)] }),
  );
  const l = loop({
    shift: shift(...[1, 2, 3, 4, 5].map((n) => ({ id: T(n) }))),
    shifts: [{ id: 'u1', started_at: at(0), issues: 5, orders: [7] }],
    orders: [
      { id: 7, kind: 'sprint', ref: 'w50', state: 'active', open: 5, done: 0, issues: [] },
      { id: 8, kind: 'issue', ref: T(9), state: 'done', open: 0, done: 1, issues: [] },
    ],
    merges: [job(T(1))],
  });
  const g = loopGraph(s, l, plain);
  expect(g.nodes).toContainEqual({
    kind: 'start',
    id: START_ID,
    at: at(0),
    shift: 'u1',
    orders: ['sprint w50'],
  });
  // Issue 2 hängt am Merge-Kreis von Issue 1, Issue 5 an der Entscheidung 4.
  expect(g.edges.filter((e) => e.kind === 'start')).toEqual(
    [T(1), T(3), T(4)].map((to) => ({ from: START_ID, to, kind: 'start' })),
  );
});

test('no start node without a shift or under activeOnly', () => {
  const s = snapshot(testIssue(1));
  const noShift = loopGraph(s, loop({ scope: [T(1)] }), plain);
  const active = loopGraph(
    s,
    loop({ scope: [T(1)], shift: shift({ id: T(1) }), runs: [run(T(1))] }),
    { ...plain, activeOnly: true },
  );
  for (const g of [noShift, active]) {
    expect(g.nodes.map((n) => n.kind)).toEqual(['issue']);
    expect(g.edges).toEqual([]);
  }
  // Ohne Knoten im Bild bleibt der Graph leer, auch mit Schicht.
  expect(loopGraph(snapshot(), loop({ shift: shift() }), plain).nodes).toEqual([]);
});

test('an issue with a merge job gets a merge node; its dependents hang on it', () => {
  const s = snapshot(testIssue(1), testIssue(2, { depends_on: [T(1)] }));
  const l = loop({
    scope: [T(1), T(2)],
    merges: [job(T(1), { status: 'merged', new_sha: 'abc1234def5678' })],
  });
  const g = loopGraph(s, l, plain);
  expect(g.nodes).toContainEqual({
    kind: 'merge',
    id: mergeNodeId(T(1)),
    issue: T(1),
    state: 'merged',
    target: 'main',
    sha: 'abc1234def5678',
    at: at(2),
    attempts: 1,
  });
  expect(g.edges).toContainEqual({ from: T(1), to: mergeNodeId(T(1)), kind: 'merge' });
  expect(g.edges).toContainEqual({ from: mergeNodeId(T(1)), to: T(2), kind: 'depends_on' });
  expect(g.edges).not.toContainEqual({ from: T(1), to: T(2), kind: 'depends_on' });
  expect(g.nodes.filter((n) => n.kind === 'merge')).toHaveLength(1);
});

test('parent and blocked_by edges stay on the issue', () => {
  const s = snapshot(
    testIssue(1, { parent: T(3) }),
    testIssue(2, { state: 'blocked', blocked_by: [T(1)] }),
    testIssue(3),
  );
  const l = loop({ scope: [T(1), T(2), T(3)], merges: [job(T(1), { status: 'merged' })] });
  expect(loopGraph(s, l, plain).edges).toEqual([
    { from: T(1), to: T(2), kind: 'blocked_by' },
    { from: T(1), to: T(3), kind: 'parent' },
    { from: T(1), to: mergeNodeId(T(1)), kind: 'merge' },
  ]);
});

const queue = (over: Partial<LoopState['queues'][number]>): LoopState['queues'][number] => ({
  repo: 'webapp',
  target: 'main',
  paused: false,
  pending: [],
  ...over,
});

test.each<{
  name: string;
  merges: LoopState['merges'];
  queues: LoopState['queues'];
  node: Partial<MergeNode>;
}>([
  {
    name: 'queued with position',
    merges: [job(T(1))],
    queues: [
      queue({
        pending: [
          { id: 9, issue: T(9), kind: 'issue' },
          { id: 1, issue: T(1), kind: 'issue' },
        ],
      }),
    ],
    node: { state: 'queued', position: 2, attempts: 1 },
  },
  {
    name: 'running with step',
    merges: [job(T(1), { status: 'running', step: 'verify', started_at: at(1) })],
    queues: [
      queue({
        running: { issue: T(1), kind: 'issue', step: 'verify', base_sha: 'b1', started_at: at(1) },
      }),
    ],
    node: { state: 'running', step: '3/5 verify', attempts: 1 },
  },
  {
    name: 'merged with sha',
    merges: [job(T(1), { status: 'merged', new_sha: 'abc1234' })],
    queues: [],
    node: { state: 'merged', sha: 'abc1234', at: at(2), attempts: 1 },
  },
  {
    name: 'failed with attempts',
    merges: [
      job(T(1), { id: 1, status: 'conflict', updated_at: at(2) }),
      job(T(1), { id: 2, status: 'verify_failed', updated_at: at(4) }),
    ],
    queues: [],
    node: { state: 'verify_failed', at: at(4), attempts: 2 },
  },
  {
    name: 'queued at the place of the work job, not of a docs job',
    merges: [job(T(1)), job(T(1), { id: 5, kind: 'docs' })],
    queues: [
      queue({
        pending: [
          { id: 5, issue: T(1), kind: 'docs' },
          { id: 1, issue: T(1), kind: 'issue' },
        ],
      }),
    ],
    node: { state: 'queued', position: 2, attempts: 1 },
  },
  {
    name: 'merged, then reverted',
    merges: [
      job(T(1), { id: 1, status: 'merged', new_sha: 'abc1234', updated_at: at(2) }),
      job(T(1), { id: 2, kind: 'revert', status: 'merged', new_sha: 'def5678', updated_at: at(4) }),
    ],
    queues: [],
    node: { state: 'reverted', sha: 'def5678', at: at(4), attempts: 1 },
  },
  {
    name: 'merged, the revert failed',
    merges: [
      job(T(1), { id: 1, status: 'merged', new_sha: 'abc1234', updated_at: at(2) }),
      job(T(1), { id: 2, kind: 'revert', status: 'conflict', updated_at: at(4) }),
    ],
    queues: [],
    node: { state: 'merged', sha: 'abc1234', at: at(2), attempts: 1 },
  },
  {
    name: 'conflict, then merged',
    merges: [
      job(T(1), { id: 1, status: 'conflict', updated_at: at(2) }),
      job(T(1), { id: 2, status: 'merged', new_sha: 'abc1234', updated_at: at(4) }),
    ],
    queues: [],
    node: { state: 'merged', sha: 'abc1234', at: at(4), attempts: 2 },
  },
])(
  'merge node states: queued with position, running with step, merged with sha, failed with attempts ($name)',
  ({ merges, queues, node }) => {
    const s = snapshot(testIssue(1));
    const l = loop({ scope: [T(1)], merges, queues });
    const g = loopGraph(s, l, plain);
    expect(g.nodes.find((n) => n.kind === 'merge')).toEqual({
      kind: 'merge',
      id: mergeNodeId(T(1)),
      issue: T(1),
      target: 'main',
      ...node,
    });
    // Die Marken der Merge-Queue bleiben am Issue-Knoten, die Liste braucht sie.
    expect(issues(g)[0]?.marks).toEqual(loopNode(s, l, T(1), 'spw').marks);
    expect(loopRows(s, l, plain).rows[0]?.marks).toEqual(loopNode(s, l, T(1), 'spw').marks);
  },
);

test('an issue whose jobs only merge docs or revert it has no merge node', () => {
  const s = snapshot(testIssue(1), testIssue(2, { depends_on: [T(1)] }));
  for (const kind of ['docs', 'revert'] as const) {
    const l = loop({
      scope: [T(1), T(2)],
      merges: [job(T(1), { kind, status: 'merged', new_sha: 'abc1234' })],
    });
    const g = loopGraph(s, l, plain);
    expect(g.nodes.filter((n) => n.kind === 'merge')).toEqual([]);
    expect(g.edges).toEqual([{ from: T(1), to: T(2), kind: 'depends_on' }]);
  }
});

const options = [
  { key: 'a', title: 'A', consequence: '' },
  { key: 'b', title: 'B', consequence: '' },
];
const triageRun = (issue: string) =>
  run(issue, { id: `triage-${issue}`, phase: 'triage', slot: 'bs-triage', started_at: at(3) });

type StandCase = {
  name: string;
  issue: Partial<ReturnType<typeof testIssue>>;
  runs?: LoopState['runs'];
  node: Partial<DecisionNode>;
};
const STAND_CASES: StandCase[] = [
  {
    name: 'the triage works on it',
    issue: { assignee: 'bs-triage' },
    runs: [triageRun(T(2))],
    node: { stand: 'triage', who: 'bs-triage', since: at(3) },
  },
  {
    name: 'the triage works on the first question of its bundle',
    issue: { assignee: 'bs-triage' },
    runs: [triageRun(T(3))],
    node: { stand: 'triage', who: 'bs-triage', since: at(3) },
  },
  {
    name: 'escalated while the run on it still runs',
    issue: {
      assignee: 'spw',
      props: { 'backstube.asked_by': T(1), 'backstube.route': 'escalated' },
    },
    runs: [triageRun(T(2))],
    node: { stand: 'escalated' },
  },
  {
    // Wieder offen nach `answered`, das Veto ist noch nicht gebucht (backstube.md §2.10.3).
    name: 'a reopened sibling still at the triage is vetoed, not under triage',
    issue: {
      assignee: 'bs-triage',
      props: { 'backstube.asked_by': T(1), 'backstube.route': 'answered' },
    },
    runs: [triageRun(T(3))],
    node: { stand: 'vetoed', vetoed: true },
  },
  {
    name: 'waiting for the triage without a running run',
    issue: { assignee: 'bs-triage' },
    node: { stand: 'pending', who: 'bs-triage' },
  },
  {
    name: 'vetoed, ahead of escalated',
    issue: {
      assignee: 'spw',
      props: {
        'backstube.asked_by': T(1),
        'backstube.route': 'escalated',
        'backstube.vetoed': true,
      },
    },
    node: { stand: 'vetoed', vetoed: true },
  },
  {
    name: 'escalated by the triage to you',
    issue: {
      assignee: 'spw',
      props: { 'backstube.asked_by': T(1), 'backstube.route': 'escalated' },
    },
    node: { stand: 'escalated' },
  },
  {
    name: 'needs your answer',
    issue: { assignee: 'spw' },
    // Ein Lauf der Triage an der Frage eines anderen Bündels gilt ihr nicht.
    runs: [triageRun(T(4))],
    node: { stand: 'answer' },
  },
  {
    name: 'for someone else',
    issue: { assignee: 'alice', props: {} },
    node: { question: false, stand: 'other', who: 'alice' },
  },
  {
    name: 'decided by the triage',
    issue: {
      state: 'done',
      assignee: 'bs-triage',
      answer: { chosen: 'b', by: 'bs-triage', at: at(5) },
      props: { 'backstube.asked_by': T(1), 'backstube.route': 'answered' },
    },
    node: { stand: 'triaged', chosen: 'b', at: at(6), faded: true },
  },
  {
    name: 'invalid by the triage',
    issue: {
      state: 'rejected',
      assignee: 'bs-triage',
      props: { 'backstube.asked_by': T(1), 'backstube.route': 'invalid' },
    },
    node: { stand: 'invalid', at: at(6), faded: true },
  },
  {
    name: 'answered after a veto',
    issue: {
      state: 'done',
      assignee: 'spw',
      answer: { chosen: ['a', 'b'], by: 'spw', at: at(5) },
      props: {
        'backstube.asked_by': T(1),
        'backstube.route': 'escalated',
        'backstube.vetoed': true,
      },
    },
    node: { stand: 'answered', who: 'spw', chosen: 'a, b', at: at(6), faded: true, vetoed: true },
  },
  {
    name: 'an orphan question cancelled without an answer',
    issue: { state: 'cancelled', assignee: 'bs-triage' },
    node: { stand: 'cancelled', at: at(6), faded: true },
  },
  {
    name: 'a decision rejected without an answer',
    issue: { state: 'rejected', assignee: 'spw' },
    node: { stand: 'cancelled', at: at(6), faded: true },
  },
  {
    name: 'an answered legacy decision',
    issue: {
      state: 'done',
      assignee: 'spw',
      type: undefined,
      decision: undefined,
      props: { kind: 'decision', 'backstube.asked_by': T(1), 'decision.chosen': 'b' },
    },
    node: { stand: 'answered', chosen: 'b', at: at(6), faded: true },
  },
];

/** Der Entscheidungsknoten eines Falls aus `STAND_CASES`. */
function standNode({ issue, runs = [] }: StandCase) {
  const asked = { 'backstube.asked_by': T(1) };
  const s = snapshot(
    testIssue(1, { state: 'blocked', blocked_by: [T(2)] }),
    testIssue(2, { type: 'decision', decision: { options }, props: asked, ...issue }),
    testIssue(3, { assignee: 'bs-triage', type: 'decision', decision: { options }, props: asked }),
    testIssue(4, {
      assignee: 'bs-triage',
      type: 'decision',
      decision: { options },
      props: { 'backstube.asked_by': T(9) },
    }),
  );
  const settled = issue.state === undefined ? {} : { settled_at: at(6) };
  const l = loop({
    scope: [T(1), T(2)],
    shift: shift({ id: T(1) }, { id: T(2), ...settled }),
    slots: [{ handle: 'bs-triage', role: 'triage' }],
    runs,
  });
  return loopGraph(s, l, plain).nodes.find((n) => n.id === T(2));
}

test.each(STAND_CASES)('decision stands ($name)', (c) => {
  expect(standNode(c)).toEqual({
    kind: 'decision',
    id: T(2),
    title: 'Issue 2',
    question: true,
    faded: false,
    ...c.node,
  });
});

test('a decision is faded exactly when its stand is settled', () => {
  // Der Renderer hängt Strichelung und Dämpfung an `faded`, nicht am Stand (ui.md §2.18).
  const settled = new Set<DecisionStand>(['triaged', 'invalid', 'cancelled', 'answered']);
  const seen = new Set<DecisionStand>();
  for (const c of STAND_CASES) {
    const n = standNode(c);
    if (n?.kind !== 'decision') throw new Error(`no decision node for ${c.name}`);
    seen.add(n.stand);
    expect(n.faded, c.name).toBe(settled.has(n.stand));
  }
  // Jeder Stand kommt in den Fällen vor, auch ein neuer.
  expect(seen).toEqual(
    new Set(
      Object.keys({
        triage: 1,
        vetoed: 1,
        pending: 1,
        escalated: 1,
        answer: 1,
        other: 1,
        triaged: 1,
        invalid: 1,
        cancelled: 1,
        answered: 1,
      } satisfies Record<DecisionStand, 1>),
    ),
  );
});

test('a question to the triage is a decision node, not an issue node', () => {
  const s = snapshot(
    testIssue(1, { state: 'blocked', blocked_by: [T(2)] }),
    testIssue(2, {
      assignee: 'bs-triage',
      type: 'decision',
      decision: { options },
      props: { 'backstube.asked_by': T(1) },
    }),
  );
  const l = loop({ scope: [T(1), T(2)], slots: [{ handle: 'bs-triage', role: 'triage' }] });
  const g = loopGraph(s, l, plain);
  expect(g.nodes.map((n) => [n.id, n.kind])).toEqual([
    [T(1), 'issue'],
    [T(2), 'decision'],
  ]);
  expect(g.nodes[1]).toMatchObject({ question: true, stand: 'pending', who: 'bs-triage' });
  // Das fragende Issue behält den Ton »Triage prüft«, die Kante ist die vorhandene `blocked_by`.
  expect(issues(g)[0]).toMatchObject({ tone: 'triage', waitsOn: [T(2)] });
  expect(g.edges).toEqual([{ from: T(2), to: T(1), kind: 'blocked_by' }]);
  // Die Liste führt die Frage weiter als Zeile.
  expect(loopRows(s, l, plain).rows.map((r) => r.id)).toEqual([T(1), T(2)]);
});

test('beyond the limit no merge node and no start edge points at a dropped issue', () => {
  const total = DEP_NODE_LIMIT + 5;
  // Eine Kette, Issue 2 ist eine Entscheidung; Merge-Jobs haben alle Arbeits-Issues.
  const all = Array.from({ length: total }, (_, i) =>
    i === 1
      ? testIssue(2, { assignee: 'spw', type: 'decision', decision: { options } })
      : testIssue(i + 1, i === 0 ? {} : { depends_on: [T(i)] }),
  );
  const s = snapshot(...all);
  const l = loop({
    shift: shift(...all.map((i) => ({ id: i.id }))),
    merges: all.flatMap((i, n) => (n === 1 ? [] : [job(i.id, { id: n })])),
  });
  const g = loopGraph(s, l, plain);
  // Die Grenze zählt Issues und Entscheidungen; Start- und Merge-Kreise kommen mit ihren Issues.
  expect(ids(g)).toHaveLength(DEP_NODE_LIMIT);
  expect(g.more).toBe(5);
  expect(loopRows(s, l, plain).more).toBe(5);
  expect(g.nodes.filter((n) => n.kind === 'decision')).toHaveLength(1);
  expect(g.nodes.filter((n) => n.kind === 'merge')).toHaveLength(DEP_NODE_LIMIT - 1);
  expect(g.nodes.filter((n) => n.kind === 'start')).toHaveLength(1);
  const shown = new Set(g.nodes.map((n) => n.id));
  for (const { id } of all.slice(DEP_NODE_LIMIT)) {
    expect(shown.has(id)).toBe(false);
    expect(shown.has(mergeNodeId(id))).toBe(false);
  }
  for (const e of g.edges) {
    expect(shown.has(e.from)).toBe(true);
    expect(shown.has(e.to)).toBe(true);
  }
  expect(g.edges.filter((e) => e.kind === 'start').map((e) => e.to)).toEqual([T(1), T(2)]);
});

test('after a conflict at the fresh base the course leads integrate back to the stored phase', () => {
  const s = snapshot(
    testIssue(1, {
      props: { 'backstube.workflow': 'flow', 'backstube.phase': 'integrate' },
    }),
  );
  const l = loop({
    scope: [T(1)],
    workflows: { flow: ['build', 'review', 'merge'] },
    integrate_targets: { flow: 'review' },
    runs: [
      run(T(1), { id: 'r1', status: 'done', ended_at: '2026-11-28T10:05:00Z' }),
      run(T(1), { id: 'r2', phase: 'integrate', started_at: '2026-11-28T10:06:00Z' }),
    ],
  });
  const pending = (state: LoopState) =>
    loopNode(s, state, T(1), 'spw').stepper.map((p) => [p.phase, p.marks]);
  // Ohne gespeicherte Rückkehr führt `integrate` zum Ziel des Workflows.
  expect(pending(l)).toEqual([
    ['build', ['done']],
    ['review', ['todo']],
    ['merge', ['todo']],
  ]);
  expect(pending({ ...l, integrate_returns: { [T(1)]: 'build' } })).toEqual([
    ['build', ['done', 'todo']],
    ['review', ['todo']],
    ['merge', ['todo']],
  ]);
});

test('under an ended shift the start points only at its members', () => {
  const s = snapshot(testIssue(1), testIssue(2));
  // Ein neuer Auftrag, den noch kein Tick aufgenommen hat, bringt Issue 2 in den Bereich.
  const l = loop({ scope: [T(2)], shift: shift({ id: T(1) }) });
  const starts = (state: LoopState) =>
    loopGraph(s, state, plain)
      .edges.filter((e) => e.kind === 'start')
      .map((e) => e.to);
  expect(starts({ ...l, shift: { ...shift({ id: T(1) }), ended_at: at(5) } })).toEqual([T(1)]);
  // Solange die Schicht offen ist, gehört der Start auch dem, den der nächste Tick aufnimmt.
  expect(starts(l)).toEqual([T(2), T(1)]);
});

test('a decision row carries the stand of its node and sorts after every status, before the outcomes', () => {
  const options = [{ key: 'a', title: 'A', consequence: '' }];
  const s = snapshot(
    testIssue(1, { props: { 'backstube.status': 'failed' } }),
    testIssue(2, { assignee: 'spw', type: 'decision', decision: { options } }),
    testIssue(3, { assignee: 'ann', type: 'decision', decision: { options } }),
    testIssue(4, { state: 'done' }),
  );
  const l = loop({
    scope: [T(1), T(2), T(3)],
    shift: shift({ id: T(1) }, { id: T(2) }, { id: T(3) }, { id: T(4), settled_at: at(1) }),
  });
  const { rows } = loopRows(s, l, plain);
  const stand = (id: string) => rows.find((r) => r.id === id)?.decision;
  expect(stand(T(2))).toMatchObject({ kind: 'decision', stand: 'answer' });
  expect(stand(T(3))).toMatchObject({ kind: 'decision', stand: 'other', who: 'ann' });
  expect(stand(T(1))).toBeUndefined();
  expect(sortLoopRows(rows, 'status', 'asc').map((r) => r.id)).toEqual([T(1), T(2), T(3), T(4)]);
  expect(sortLoopRows(rows, 'status', 'desc').map((r) => r.id)).toEqual([T(4), T(2), T(3), T(1)]);
});
