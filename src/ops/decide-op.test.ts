import { catchErr, reasonOf } from '../../test/helpers/catch.ts';
import { I, seqBytes, snap } from '../../test/helpers/snapshot.ts';
import type { Issue } from '../core/schemas.ts';
import { type ApplyContext, applyOperation } from './apply.ts';
import type { Operation, OpOf } from './operation.ts';

const ctx = (actor = 'alice'): ApplyContext => ({
  actor,
  now: '2026-12-08T08:00:00Z',
  randomBytes: seqBytes(),
});

const AT = '2026-12-08T10:40:00Z';
const opt = (key: string) => ({ key, title: key, consequence: '' });
const options = [opt('a'), opt('b'), opt('c')];
type Spec = NonNullable<Parameters<typeof snap>[0]>['issues'];

const decision = (extra: Partial<Issue> = {}): Spec => [
  { id: I(1), type: 'decision', decision: { options }, ...extra },
];
const decide = (answer: Omit<OpOf<'issue.decide'>['answer'], 'at'>): Operation => ({
  op: 'issue.decide',
  id: I(1),
  answer: { ...answer, at: AT },
});
const run = (issues: Spec, op: Operation, actor = 'alice') =>
  applyOperation(snap({ issues }), op, ctx(actor));
const fail = (issues: Spec, op: Operation) => catchErr(() => run(issues, op));
const data = (r: ReturnType<typeof run>): Issue =>
  (r.snapshot.issues.get(I(1)) as { data: Issue }).data;

describe('issue.decide', () => {
  test('answers a todo decision', () => {
    const r = run(decision(), decide({ chosen: 'b' }));
    const d = data(r);
    expect([d.state, d.answer, d.paused_from]).toEqual([
      'done',
      { chosen: 'b', by: 'alice', at: AT },
      undefined,
    ]);
  });

  test('an absent at is the time of the Write and the recorded operation carries it', () => {
    const op: Operation = { op: 'issue.decide', id: I(1), answer: { chosen: 'b' } };
    const r = run(decision(), op);
    expect(data(r).answer?.at).toBe('2026-12-08T08:00:00Z');
    expect(r.recorded).toMatchObject({ answer: { chosen: 'b', at: '2026-12-08T08:00:00Z' } });
  });

  test('replaying the recorded operation keeps its time, whatever the clock says', () => {
    const op: Operation = { op: 'issue.decide', id: I(1), answer: { chosen: 'b' } };
    const recorded = run(decision(), op).recorded;
    const later = applyOperation(snap({ issues: decision() }), recorded, {
      ...ctx(),
      now: '2027-01-01T00:00:00Z',
    });
    expect(data(later).answer?.at).toBe('2026-12-08T08:00:00Z');
  });

  test('answers an on_hold decision and drops paused_from', () => {
    const r = run(decision({ state: 'on_hold' }), decide({ chosen: 'b', reason: 'Darum.' }));
    const d = data(r);
    expect([d.state, d.paused_from, d.answer?.reason]).toEqual(['done', undefined, 'Darum.']);
  });

  test('an own answer needs decision.own', () => {
    const r = run(
      decision({ decision: { options, own: true } }),
      decide({ own: 'Etwas ganz anderes.' }),
    );
    expect(data(r).answer?.own).toBe('Etwas ganz anderes.');
    const err = fail(decision(), decide({ own: 'x' }));
    expect(reasonOf(err)).toBe('schema');
  });

  test('multi stores the keys in option order and records them so', () => {
    const issues = decision({ decision: { options, multi: true } });
    const r = run(issues, decide({ chosen: ['c', 'a'] }));
    expect(data(r).answer?.chosen).toEqual(['a', 'c']);
    expect(r.recorded).toMatchObject({ answer: { chosen: ['a', 'c'] } });
  });

  test('multi with duplicates is a schema violation', () => {
    const issues = decision({ decision: { options, multi: true } });
    const err = fail(issues, decide({ chosen: ['a', 'a'] }));
    expect([reasonOf(err), err.message]).toEqual(['schema', expect.stringContaining('Duplikate')]);
  });

  test.each([
    ['unknown key', decision(), { chosen: 'z' }],
    ['list without multi', decision(), { chosen: ['a', 'b'] }],
    ['single key with multi', decision({ decision: { options, multi: true } }), { chosen: 'a' }],
    ['both', decision({ decision: { options, own: true } }), { chosen: 'a', own: 'x' }],
    ['neither', decision(), {}],
  ] as [string, Spec, Omit<OpOf<'issue.decide'>['answer'], 'at'>][])(
    'refused: %s',
    (_, issues, answer) => {
      expect(reasonOf(fail(issues, decide(answer)))).toBe('schema');
    },
  );

  test('a task without type is refused', () => {
    const err = fail([{ id: I(1) }], decide({ chosen: 'a' }));
    expect(reasonOf(err)).toBe('schema');
  });

  test.each(['rejected', 'cancelled'] as const)('a %s decision is refused', (state) => {
    expect(reasonOf(fail(decision({ state }), decide({ chosen: 'a' })))).toBe('transition');
  });

  const answered = (chosen: string | string[] = 'a', extra: Partial<Issue['decision']> = {}) =>
    decision({
      state: 'done',
      decision: { options, ...extra },
      answer: { chosen, by: 'spw', at: '2026-12-08T09:00:00Z' },
    });

  test('the same answer on a decided decision is a no-op', () => {
    const r = run(answered(), decide({ chosen: 'a', reason: 'anders begründet' }));
    expect([r.noop, r.changes]).toEqual([true, []]);
  });

  test('the same multi answer in another order is a no-op', () => {
    const r = run(answered(['a', 'c'], { multi: true }), decide({ chosen: ['c', 'a'] }));
    expect(r.noop).toBe(true);
  });

  test('the same own answer is a no-op', () => {
    const issues = decision({
      state: 'done',
      decision: { options, own: true },
      answer: { own: 'Mein Weg', by: 'spw', at: '2026-12-08T09:00:00Z' },
    });
    expect(run(issues, decide({ own: 'Mein Weg' })).noop).toBe(true);
  });

  test('a different answer on a decided decision is a precondition conflict', () => {
    const err = fail(answered(), decide({ chosen: 'b' }));
    expect([err.exitCode, reasonOf(err)]).toEqual([4, 'precondition']);
  });
});

describe('issue.edit set.decision', () => {
  const two = { options: [opt('a'), opt('b')] };
  const next = { options: [opt('a'), { ...opt('b'), consequence: 'Teuer.' }], recommended: 'b' };
  const edit = (from: unknown, to: unknown): Operation =>
    ({ op: 'issue.edit', id: I(1), set: { decision: { from, to } } }) as Operation;

  test('replaces the whole value while unanswered', () => {
    const r = run(decision({ decision: two }), edit(two, next));
    expect(data(r).decision).toEqual(next);
  });

  test('a stale from is a precondition conflict', () => {
    const err = fail(decision({ decision: two }), edit({ options: [opt('a'), opt('x')] }, next));
    expect(reasonOf(err)).toBe('precondition');
  });

  test('is refused once answered', () => {
    const issues = decision({
      state: 'done',
      decision: two,
      answer: { chosen: 'a', by: 'spw', at: AT },
    });
    expect(reasonOf(fail(issues, edit(two, next)))).toBe('precondition');
  });

  test('is refused on a task', () => {
    expect(reasonOf(fail([{ id: I(1) }], edit(two, next)))).toBe('schema');
  });
});

describe('issue.create with type decision', () => {
  const create = (extra: Record<string, unknown>) =>
    applyOperation(
      snap({}),
      { op: 'issue.create', title: 'Q', type: 'decision', ...extra } as Operation,
      ctx(),
    );

  test('defaults to todo and records it', () => {
    const r = create({ decision: { options: [opt('a'), opt('b')] } });
    expect(r.recorded).toMatchObject({ state: 'todo', type: 'decision' });
    const created = [...r.snapshot.issues.values()][0]?.data;
    expect([created?.type, created?.state]).toEqual(['decision', 'todo']);
  });

  test('without decision is refused', () => {
    expect(reasonOf(catchErr(() => create({})))).toBe('schema');
  });

  test('another explicit state is refused', () => {
    const err = catchErr(() =>
      create({ state: 'done', decision: { options: [opt('a'), opt('b')] } }),
    );
    expect([reasonOf(err), err.hint]).toEqual([
      'transition',
      expect.stringContaining('backe issue decide'),
    ]);
    expect((err.details as { ids?: string[] }).ids).toHaveLength(1);
  });

  test('decision without type is refused', () => {
    const err = catchErr(() =>
      applyOperation(
        snap({}),
        { op: 'issue.create', title: 'Q', decision: { options: [opt('a'), opt('b')] } },
        ctx(),
      ),
    );
    expect(reasonOf(err)).toBe('schema');
  });
});
