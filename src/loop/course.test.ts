import { currentStep, issueCourse, phaseMarks } from './course.ts';
import type { LoopState } from './read-model-types.ts';

type Run = LoopState['runs'][number];
type Merge = LoopState['merges'][number];

const T = (min: number) => new Date(Date.UTC(2026, 11, 10, 10, min)).toISOString();
const P = ['build', 'review', 'merge'];
const r = (
  n: number,
  phase: string,
  status: Run['status'],
  slot = phase === 'review' ? 'bs-review' : 'bs-w2',
): Run => ({
  id: `r${n}`,
  issue: 'bk-1',
  phase,
  slot,
  harness: 'claude-acp',
  status,
  started_at: T(n * 10),
  heartbeat_at: T(n * 10),
  ...(status === 'running' ? {} : { ended_at: T(n * 10 + 5) }),
});
const m = (n: number, status: Merge['status']): Merge => ({
  id: n,
  issue: 'bk-1',
  kind: 'issue',
  repo: 'backe',
  target: 'main',
  status,
  created_at: T(n * 10),
  updated_at: T(n * 10 + 5),
});
const shape = (course: ReturnType<typeof issueCourse>) =>
  course.map((p) => p.steps.map((s) => [s.phase, s.outcome]));

test('the screenshot case: three passes, a continued build, two rejected reviews', () => {
  const course = issueCourse({
    runs: [
      r(1, 'build', 'done'),
      r(2, 'review', 'done'),
      r(3, 'build', 'waiting'),
      r(4, 'build', 'done'),
      r(5, 'review', 'done'),
      r(6, 'build', 'running'),
    ],
    merges: [],
    phases: P,
    open: true,
  });
  expect(shape(course)).toEqual([
    [
      ['build', 'done'],
      ['review', 'rejected'],
    ],
    [
      ['build', 'done'],
      ['review', 'rejected'],
    ],
    [
      ['build', 'running'],
      ['review', 'todo'],
      ['merge', 'todo'],
    ],
  ]);
  expect(course.map((p) => p.n)).toEqual([1, 2, 3]);
  expect(course[1]?.steps[0]?.runs.map((x) => x.end)).toEqual(['asked', 'done']);
  expect(course[1]?.steps[0]).toMatchObject({ started_at: T(30), ended_at: T(45) });
  expect(course[2]?.steps[0]?.runs[0]).not.toHaveProperty('ended_at');
  expect(course[2]?.steps[0]).not.toHaveProperty('ended_at');
  expect(phaseMarks(course, P)).toEqual([
    { phase: 'build', marks: ['done', 'done', 'running'] },
    { phase: 'review', marks: ['rejected', 'rejected', 'todo'] },
    { phase: 'merge', marks: ['todo'] },
  ]);
  expect(currentStep(course)).toMatchObject({ pass: 3, step: { phase: 'build' } });
});

test('a waiting last run is an open question', () => {
  const runs = [r(1, 'build', 'done'), r(2, 'review', 'done')];
  const waiting = issueCourse({
    runs: [...runs, r(3, 'build', 'waiting')],
    merges: [],
    phases: P,
    open: true,
  });
  expect(shape(waiting)).toEqual([
    [
      ['build', 'done'],
      ['review', 'rejected'],
    ],
    [
      ['build', 'asking'],
      ['review', 'todo'],
      ['merge', 'todo'],
    ],
  ]);
  expect(waiting[1]?.steps[0]?.runs.map((x) => x.end)).toEqual(['asked']);

  const parked = issueCourse({
    runs: [...runs, r(3, 'build', 'parked')],
    merges: [],
    phases: P,
    open: true,
  });
  expect(parked[1]?.steps[0]).toMatchObject({ outcome: 'asking', runs: [{ end: 'parked' }] });

  const live = { ...r(3, 'build', 'running'), asking_until: T(40) };
  const asking = issueCourse({ runs: [...runs, live], merges: [], phases: P, open: true });
  expect(asking[1]?.steps[0]).toMatchObject({ outcome: 'asking', runs: [{ end: 'asking' }] });
  expect(currentStep(asking)).toMatchObject({
    pass: 2,
    step: { phase: 'build', outcome: 'asking' },
  });

  // Folgt auf die Rückfrage ein Schritt einer anderen Phase, ist sie verlassen, nicht offen.
  const left = issueCourse({
    runs: [...runs, r(3, 'build', 'waiting'), r(4, 'review', 'running')],
    merges: [],
    phases: P,
    open: true,
  });
  expect(shape(left)[1]).toEqual([
    ['build', 'killed'],
    ['review', 'running'],
    ['merge', 'todo'],
  ]);
});

test('a failed run followed by a retry is one step', () => {
  const course = issueCourse({
    runs: [r(1, 'build', 'failed'), r(2, 'build', 'stalled'), r(3, 'build', 'done')],
    merges: [],
    phases: P,
    open: true,
  });
  expect(shape(course)).toEqual([
    [
      ['build', 'done'],
      ['review', 'todo'],
      ['merge', 'todo'],
    ],
  ]);
  expect(course[0]?.steps[0]?.runs).toEqual([
    {
      id: 'r1',
      slot: 'bs-w2',
      harness: 'claude-acp',
      started_at: T(10),
      ended_at: T(15),
      end: 'failed',
    },
    {
      id: 'r2',
      slot: 'bs-w2',
      harness: 'claude-acp',
      started_at: T(20),
      ended_at: T(25),
      end: 'stalled',
    },
    {
      id: 'r3',
      slot: 'bs-w2',
      harness: 'claude-acp',
      started_at: T(30),
      ended_at: T(35),
      end: 'done',
    },
  ]);
  expect(course[0]?.steps[0]).toMatchObject({ started_at: T(10), ended_at: T(35) });
});

test('a conflict leads to a new pass starting with integrate', () => {
  const runs = [r(1, 'build', 'done'), r(2, 'review', 'done')];
  const course = issueCourse({
    runs: [...runs, r(4, 'integrate', 'done'), r(5, 'review', 'done')],
    merges: [m(3, 'conflict'), m(6, 'merged')],
    phases: P,
    open: true,
  });
  expect(shape(course)).toEqual([
    [
      ['build', 'done'],
      ['review', 'done'],
      ['merge', 'conflict'],
    ],
    [
      ['integrate', 'done'],
      ['review', 'done'],
      ['merge', 'merged'],
    ],
  ]);
  expect(course[0]?.steps[2]).toMatchObject({ started_at: T(30), ended_at: T(35), runs: [] });
  expect(course[0]?.steps[2]?.merges.map((x) => x.id)).toEqual([3]);
  expect(phaseMarks(course, P)).toEqual([
    { phase: 'build', marks: ['done'] },
    { phase: 'review', marks: ['done', 'done'] },
    { phase: 'merge', marks: ['conflict', 'merged'] },
  ]);

  // Hinter `integrate` stehen die Phasen ab seinem Ziel aus; ohne Ziel sicher nur `merge`.
  const integrating = {
    runs: [...runs, r(4, 'integrate', 'running')],
    merges: [m(3, 'verify_failed')],
    phases: P,
    open: true,
  };
  const first = [
    ['build', 'done'],
    ['review', 'done'],
    ['merge', 'verify_failed'],
  ];
  expect(shape(issueCourse({ ...integrating, integrateTo: 'review' }))).toEqual([
    first,
    [
      ['integrate', 'running'],
      ['review', 'todo'],
      ['merge', 'todo'],
    ],
  ]);
  expect(shape(issueCourse(integrating))).toEqual([
    first,
    [
      ['integrate', 'running'],
      ['merge', 'todo'],
    ],
  ]);
});

test('close before the doc merge stays in its pass', () => {
  const phases = ['spec', 'plan', 'build', 'review', 'merge'];
  const course = issueCourse({
    runs: [r(1, 'spec', 'done'), r(2, 'plan', 'done'), r(4, 'close', 'done')],
    merges: [
      { ...m(3, 'merged'), kind: 'docs' },
      { ...m(5, 'merged'), kind: 'docs' },
    ],
    phases,
    open: false,
  });
  expect(shape(course)).toEqual([
    [
      ['spec', 'done'],
      ['plan', 'done'],
      ['merge', 'merged'],
      ['close', 'done'],
      ['merge', 'merged'],
    ],
  ]);
  // Hinter `close` steht nichts aus: Ob ein Doku-Merge folgt, hängt am Proposal-Bezug.
  const closing = issueCourse({
    runs: [r(1, 'spec', 'done'), r(2, 'plan', 'done'), r(4, 'close', 'running')],
    merges: [{ ...m(3, 'merged'), kind: 'docs' }],
    phases,
    open: true,
  });
  expect(shape(closing).at(-1)?.at(-1)).toEqual(['close', 'running']);
});

test('a revert job is its own step and opens a new pass', () => {
  const runs = [r(1, 'build', 'done'), r(2, 'review', 'done')];
  const reverted = {
    runs,
    merges: [m(3, 'merged'), { ...m(4, 'merged'), kind: 'revert' as const }],
  };
  const course = issueCourse({
    ...reverted,
    runs: [...runs, r(5, 'build', 'running')],
    phases: P,
    open: true,
  });
  expect(shape(course)).toEqual([
    [
      ['build', 'done'],
      ['review', 'done'],
      ['merge', 'merged'],
    ],
    [
      ['revert', 'merged'],
      ['build', 'running'],
      ['review', 'todo'],
      ['merge', 'todo'],
    ],
  ]);
  expect(course[1]?.steps[0]?.merges.map((x) => [x.id, x.kind])).toEqual([[4, 'revert']]);
  // Was nach einem Revert kommt, lässt sich nicht ableiten: Ohne spätere Läufe steht nichts aus.
  expect(shape(issueCourse({ ...reverted, phases: P, open: true }))[1]).toEqual([
    ['revert', 'merged'],
  ]);
  const queued = issueCourse({
    runs,
    merges: [m(3, 'merged'), { ...m(4, 'pending'), kind: 'revert' }],
    phases: P,
    open: true,
  });
  expect(shape(queued)[1]).toEqual([['revert', 'queued']]);
});

test('consecutive merge jobs are one merge step with its attempts', () => {
  const runs = [r(1, 'build', 'done'), r(2, 'review', 'done')];
  const course = issueCourse({
    runs,
    merges: [m(3, 'push_rejected'), { ...m(4, 'running'), step: '3/5 verify', started_at: T(41) }],
    phases: P,
    open: true,
  });
  expect(shape(course)).toEqual([
    [
      ['build', 'done'],
      ['review', 'done'],
      ['merge', 'running'],
    ],
  ]);
  const merge = course[0]?.steps[2];
  expect(merge?.merges.map((x) => [x.id, x.status, x.step])).toEqual([
    [3, 'push_rejected', undefined],
    [4, 'running', '3/5 verify'],
  ]);
  expect(merge?.started_at).toBe(T(30));
  expect(merge?.ended_at).toBeUndefined();

  const queued = issueCourse({
    runs,
    merges: [m(3, 'push_rejected'), m(4, 'pending')],
    phases: P,
    open: true,
  });
  expect(queued[0]?.steps[2]).toMatchObject({ phase: 'merge', outcome: 'queued' });
  expect(currentStep(queued)).toMatchObject({
    pass: 1,
    step: { phase: 'merge', outcome: 'queued' },
  });
});

test('a merged issue has nothing pending', () => {
  const runs = [r(1, 'build', 'done'), r(2, 'review', 'done')];
  const merged = issueCourse({
    runs,
    merges: [m(3, 'merged')],
    phases: ['build', 'review', 'merge', 'docs'],
    open: true,
  });
  expect(shape(merged)).toEqual([
    [
      ['build', 'done'],
      ['review', 'done'],
      ['merge', 'merged'],
    ],
  ]);
  expect(merged[0]?.steps[2]?.ended_at).toBe(T(35));

  const closed = issueCourse({ runs: [r(1, 'build', 'done')], merges: [], phases: P, open: false });
  expect(shape(closed)).toEqual([[['build', 'done']]]);

  // `merge` ohne Eintrag im Workflow und `close` liegen hinter allen Phasen: kein Rücksprung.
  const split = issueCourse({
    runs: [...runs, r(4, 'close', 'done')],
    merges: [m(3, 'merged')],
    phases: ['build', 'review'],
    open: true,
  });
  expect(shape(split)).toEqual([
    [
      ['build', 'done'],
      ['review', 'done'],
      ['merge', 'merged'],
      ['close', 'done'],
    ],
  ]);
});

test('an issue without runs has one pass of todo steps from its phase', () => {
  const fromPhase = issueCourse({ runs: [], merges: [], phases: P, open: true, phase: 'review' });
  expect(fromPhase).toEqual([
    {
      n: 1,
      steps: [
        { phase: 'review', outcome: 'todo', runs: [], merges: [] },
        { phase: 'merge', outcome: 'todo', runs: [], merges: [] },
      ],
    },
  ]);
  expect(currentStep(fromPhase)).toBeUndefined();
  expect(phaseMarks(fromPhase, P)).toEqual([
    { phase: 'build', marks: [] },
    { phase: 'review', marks: ['todo'] },
    { phase: 'merge', marks: ['todo'] },
  ]);

  const fromStart = issueCourse({ runs: [], merges: [], phases: P, open: true });
  expect(shape(fromStart)).toEqual([
    [
      ['build', 'todo'],
      ['review', 'todo'],
      ['merge', 'todo'],
    ],
  ]);
  expect(issueCourse({ runs: [], merges: [], phases: P, open: false })).toEqual([]);
  expect(issueCourse({ runs: [], merges: [], phases: [], open: true })).toEqual([]);
  // `integrate` und `close` stehen selbst aus, dahinter dasselbe wie nach einem Lauf; eine andere
  // Phase außerhalb des Workflows nennt nichts.
  const none = { runs: [], merges: [], phases: P, open: true };
  expect(shape(issueCourse({ ...none, phase: 'integrate', integrateTo: 'review' }))).toEqual([
    [
      ['integrate', 'todo'],
      ['review', 'todo'],
      ['merge', 'todo'],
    ],
  ]);
  expect(shape(issueCourse({ ...none, phase: 'integrate' }))).toEqual([
    [
      ['integrate', 'todo'],
      ['merge', 'todo'],
    ],
  ]);
  expect(shape(issueCourse({ ...none, phase: 'close' }))).toEqual([[['close', 'todo']]]);
  expect(issueCourse({ ...none, phase: 'nope' })).toEqual([]);
});

test('triage runs are skipped', () => {
  const course = issueCourse({
    runs: [r(1, 'build', 'waiting'), r(2, 'triage', 'done', 'bs-triage'), r(3, 'build', 'running')],
    merges: [],
    phases: P,
    open: true,
    triage: 'bs-triage',
  });
  expect(shape(course)).toEqual([
    [
      ['build', 'running'],
      ['review', 'todo'],
      ['merge', 'todo'],
    ],
  ]);
  expect(course[0]?.steps[0]?.runs.map((x) => x.id)).toEqual(['r1', 'r3']);
});

test('equal started_at orders by id', () => {
  const build = { ...r(1, 'build', 'done'), id: 'r9' };
  const review = { ...r(1, 'review', 'done'), id: 'r10' };
  const course = issueCourse({
    runs: [review, build],
    merges: [
      { ...m(3, 'pending'), id: 10 },
      { ...m(3, 'push_rejected'), id: 9 },
    ],
    phases: P,
    open: true,
  });
  expect(shape(course)).toEqual([
    [
      ['build', 'done'],
      ['review', 'done'],
      ['merge', 'queued'],
    ],
  ]);
  expect(course[0]?.steps[2]?.merges.map((x) => x.id)).toEqual([9, 10]);
});

test('with unknown phases every step stays in one pass', () => {
  const course = issueCourse({
    runs: [
      r(1, 'build', 'done'),
      r(2, 'review', 'done'),
      r(4, 'integrate', 'done'),
      r(5, 'build', 'running'),
    ],
    merges: [m(3, 'conflict')],
    phases: [],
    open: true,
  });
  expect(shape(course)).toEqual([
    [
      ['build', 'done'],
      ['review', 'done'],
      ['merge', 'conflict'],
      ['integrate', 'done'],
      ['build', 'running'],
    ],
  ]);
  expect(phaseMarks(course, [])).toEqual([]);
  expect(currentStep(course)).toMatchObject({
    pass: 1,
    step: { phase: 'build', outcome: 'running' },
  });
});

test('a phase the property already moved to is pending behind the ended last step', () => {
  const runs = [r(1, 'build', 'done'), r(2, 'review', 'done')];
  // Das Review hat zurückgewiesen, der nächste Build wartet auf einen Slot.
  const back = issueCourse({ runs, merges: [], phases: P, open: true, phase: 'build' });
  expect(shape(back)).toEqual([
    [
      ['build', 'done'],
      ['review', 'rejected'],
    ],
    [
      ['build', 'todo'],
      ['review', 'todo'],
      ['merge', 'todo'],
    ],
  ]);
  expect(back[0]?.steps[1]).toMatchObject({ ended_at: T(25) });
  expect(currentStep(back, 'build')).toMatchObject({ pass: 2, step: { phase: 'build' } });
  // Ohne die Phase bleibt es der letzte Schritt.
  expect(currentStep(back)).toMatchObject({ pass: 1, step: { phase: 'review' } });

  // Nach `integrate` beginnt der nächste Schritt keinen Durchgang, auch als ausstehender nicht.
  const integrated = issueCourse({
    runs: [r(1, 'build', 'done'), r(4, 'integrate', 'done')],
    merges: [m(3, 'conflict')],
    phases: P,
    open: true,
    phase: 'build',
  });
  expect(shape(integrated).at(-1)).toEqual([
    ['integrate', 'done'],
    ['build', 'todo'],
    ['review', 'todo'],
    ['merge', 'todo'],
  ]);
});

test('the next phase forward stays in the pass', () => {
  const course = issueCourse({
    runs: [r(1, 'build', 'done')],
    merges: [],
    phases: P,
    open: true,
    phase: 'review',
  });
  expect(shape(course)).toEqual([
    [
      ['build', 'done'],
      ['review', 'todo'],
      ['merge', 'todo'],
    ],
  ]);
  expect(currentStep(course, 'review')).toMatchObject({ pass: 1, step: { phase: 'review' } });
});

test('the property counts only once the last step has ended, and only while open', () => {
  const running = issueCourse({
    runs: [r(1, 'build', 'done'), r(2, 'review', 'running')],
    merges: [],
    phases: P,
    open: true,
    phase: 'build',
  });
  expect(shape(running)).toEqual([
    [
      ['build', 'done'],
      ['review', 'running'],
      ['merge', 'todo'],
    ],
  ]);
  expect(currentStep(running, 'build')).toMatchObject({ pass: 1, step: { phase: 'review' } });

  // Ein Merge-Job in der Queue arbeitet noch: Die Phase dahinter zählt nicht.
  const queued = issueCourse({
    runs: [r(1, 'build', 'done'), r(2, 'review', 'done')],
    merges: [m(3, 'pending')],
    phases: P,
    open: true,
    phase: 'integrate',
  });
  expect(shape(queued)).toEqual([
    [
      ['build', 'done'],
      ['review', 'done'],
      ['merge', 'queued'],
    ],
  ]);

  const settled = issueCourse({
    runs: [r(1, 'build', 'done'), r(2, 'review', 'done')],
    merges: [],
    phases: P,
    open: false,
    phase: 'build',
  });
  expect(shape(settled)).toEqual([
    [
      ['build', 'done'],
      ['review', 'done'],
    ],
  ]);
});

test('an asking run of a settled issue reads as left, not as an open question', () => {
  const course = issueCourse({
    runs: [r(1, 'build', 'done'), r(2, 'review', 'done'), r(3, 'build', 'waiting')],
    merges: [],
    phases: P,
    open: false,
  });
  expect(shape(course)[1]).toEqual([['build', 'killed']]);
  const parked = issueCourse({
    runs: [r(1, 'build', 'parked')],
    merges: [],
    phases: P,
    open: false,
  });
  expect(shape(parked)).toEqual([[['build', 'killed']]]);
});

test('a done step before a revert stays done: no reviewer sent it back', () => {
  const course = issueCourse({
    runs: [r(1, 'build', 'done'), r(3, 'close', 'done')],
    merges: [m(2, 'merged'), { ...m(4, 'merged'), kind: 'revert' }],
    phases: P,
    open: false,
  });
  expect(shape(course)).toEqual([
    [
      ['build', 'done'],
      ['merge', 'merged'],
      ['close', 'done'],
    ],
    [['revert', 'merged']],
  ]);
});

test('after a conflict at the fresh base, integrate leads back to the stored phase', () => {
  // Der Build stand fertig, der frische Stand ergab einen Konflikt: `integrate` führt zurück zu
  // `build` (`integrate_returns`), nicht zum Ziel des Workflows.
  const course = issueCourse({
    runs: [r(1, 'build', 'done'), r(2, 'integrate', 'running')],
    merges: [],
    phases: P,
    open: true,
    integrateTo: 'build',
  });
  expect(shape(course).at(-1)).toEqual([
    ['integrate', 'running'],
    ['build', 'todo'],
    ['review', 'todo'],
    ['merge', 'todo'],
  ]);
});
