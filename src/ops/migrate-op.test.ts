import { catchErr, reasonOf } from '../../test/helpers/catch.ts';
import { I, seqBytes, snap } from '../../test/helpers/snapshot.ts';
import type { Issue } from '../core/schemas.ts';
import type { BacklogSnapshot } from '../store/snapshot.ts';
import { type ApplyContext, applyOperation } from './apply.ts';
import { applyBatch } from './batch.ts';
import { type DoneInfo, planMigration } from './migrate-op.ts';
import type { OpOf } from './operation.ts';

type Spec = NonNullable<Parameters<typeof snap>[0]>['issues'];

const OPTIONS = [
  { key: 'a', title: 'Nur Top-Level', consequence: 'Flach.' },
  { key: 'b', title: 'Mit Sub-Issues', consequence: 'Verschachtelt.' },
];
const PROPS = {
  kind: 'decision',
  'decision.options': OPTIONS,
  'decision.recommended': 'b',
} as const;
const COMMIT = 'c'.repeat(40);
const DONE: DoneInfo = {
  commit: COMMIT,
  actor: 'alice',
  at: '2026-12-01T10:00:00Z',
  chosen: undefined,
  reason: 'Der Report braucht beides.',
};

const ctx = (actor = 'spw'): ApplyContext => ({
  actor,
  now: '2026-12-08T08:00:00Z',
  randomBytes: seqBytes(),
});

/** Snapshot mit Issue `I(1)` aus `issue`; `body` setzt seinen Body. */
function one(issue: Partial<Issue>, body = '', more: Spec = []): BacklogSnapshot {
  const s = snap({ users: ['backstube'], issues: [{ id: I(1), ...issue }, ...(more ?? [])] });
  const entity = s.issues.get(I(1));
  if (entity !== undefined) s.issues.set(I(1), { ...entity, body });
  return s;
}

const plan = (s: BacklogSnapshot, done: ReadonlyMap<string, DoneInfo> = new Map()) =>
  planMigration(s, done);
const entry = (s: BacklogSnapshot, done?: ReadonlyMap<string, DoneInfo>) =>
  plan(s, done).op.issues[0];

describe('planMigration (rueckfragen.md §2.11.6)', () => {
  test('options, recommendation and multi come from the properties', () => {
    const e = entry(one({ props: { ...PROPS, 'decision.multi': true } }));
    expect(e).toEqual({
      id: I(1),
      type: 'decision',
      decision: { options: OPTIONS, recommended: 'b', multi: true, own: true },
      state: 'todo',
    });
  });

  test('options only in the body are read from the body', () => {
    const body = ['Frage?', '', '- **a: Nur Top-Level** — Flach.', '- **b: Mit Sub-Issues**'].join(
      '\n',
    );
    const e = entry(one({ props: { kind: 'question' } }, body));
    expect(e?.decision.options.map((o) => o.key)).toEqual(['a', 'b']);
  });

  test('an escalation of the Backstube without options takes continue and hold, no own answer', () => {
    const e = entry(one({ creator: 'backstube', props: { kind: 'decision' } }));
    expect(e?.decision).toEqual({
      options: [
        { key: 'continue', title: 'continue', consequence: '' },
        { key: 'hold', title: 'hold', consequence: '' },
      ],
      recommended: 'continue',
    });
  });

  test('a question of the Backstube with asked_by takes no own answer', () => {
    const e = entry(one({ creator: 'backstube', props: { ...PROPS, 'backstube.asked_by': I(9) } }));
    expect(e?.decision.own).toBeUndefined();
  });

  test('a question of a worker takes an own answer', () => {
    expect(entry(one({ creator: 'claude-1', props: PROPS }))?.decision.own).toBe(true);
  });

  test.each([
    ['backlog', 'todo'],
    ['in_progress', 'todo'],
    ['review', 'todo'],
    ['todo', 'todo'],
    ['on_hold', 'on_hold'],
    ['rejected', 'rejected'],
    ['cancelled', 'cancelled'],
  ] as const)('state %s becomes %s', (from, to) => {
    expect(entry(one({ state: from, props: PROPS }))?.state).toBe(to);
  });

  test('blocked becomes todo', () => {
    const s = one({ state: 'blocked', blocked_by: [I(2)], props: PROPS }, '', [{ id: I(2) }]);
    expect(entry(s)?.state).toBe('todo');
  });

  test('done with a key becomes chosen, by and at from the done commit, reason from its comment', () => {
    const s = one({ state: 'done', props: { ...PROPS, 'decision.chosen': 'b' } });
    expect(entry(s, new Map([[I(1), DONE]]))?.answer).toEqual({
      chosen: 'b',
      by: 'alice',
      reason: 'Der Report braucht beides.',
      at: '2026-12-01T10:00:00Z',
      from_commit: COMMIT,
    });
  });

  test('done with free text becomes own', () => {
    const s = one({ state: 'done', props: { ...PROPS, 'decision.chosen': 'Beides, aber später' } });
    const { reason: _, ...info } = DONE;
    expect(entry(s, new Map([[I(1), info]]))?.answer).toEqual({
      own: 'Beides, aber später',
      by: 'alice',
      at: '2026-12-01T10:00:00Z',
      from_commit: COMMIT,
    });
  });

  test('multi takes a list of keys in option order', () => {
    const s = one({
      state: 'done',
      props: { ...PROPS, 'decision.multi': true, 'decision.chosen': ['b', 'a'] },
    });
    expect(entry(s, new Map([[I(1), DONE]]))?.answer?.chosen).toEqual(['a', 'b']);
  });

  test.each([
    ['done without decision.chosen', { state: 'done', props: PROPS }, 'done_without_answer'],
    ['no valid options', { props: { kind: 'decision' } }, 'no_options'],
    [
      'free text on a Backstube decision',
      { state: 'done', creator: 'backstube', props: { ...PROPS, 'decision.chosen': 'x y' } },
      'invalid_answer',
    ],
  ] as [string, Partial<Issue>, string][])('%s is skipped', (_, issue, reason) => {
    const r = plan(one(issue), new Map([[I(1), DONE]]));
    expect([r.op.issues, r.skipped]).toEqual([[], [{ id: I(1), reason }]]);
  });

  test('done without a provable done commit is skipped', () => {
    const r = plan(one({ state: 'done', props: { ...PROPS, 'decision.chosen': 'a' } }));
    expect(r.skipped).toEqual([{ id: I(1), reason: 'no_done_commit' }]);
  });

  test('a decision with sub-issues is skipped', () => {
    const r = plan(one({ props: PROPS }, '', [{ id: I(2), parent: I(1) }]));
    expect(r.skipped).toEqual([{ id: I(1), reason: 'has_children' }]);
  });

  test('issues without kind and issues with a type are left alone', () => {
    const s = snap({
      issues: [
        { id: I(1) },
        { id: I(2), props: { kind: 'bug' } },
        { id: I(3), type: 'decision', decision: { options: OPTIONS }, props: { kind: 'decision' } },
      ],
    });
    expect(plan(s)).toEqual({ op: { op: 'backlog.migrate', issues: [] }, skipped: [] });
  });
});

describe('backlog.migrate', () => {
  const s = () =>
    one({ state: 'blocked', blocked_by: [I(2)], props: { ...PROPS, other: 1 } }, 'Body', [
      { id: I(2) },
      { id: I(3), state: 'on_hold', props: PROPS },
      { id: I(4), state: 'done', props: { ...PROPS, 'decision.chosen': 'a' } },
    ]);
  const done = new Map([[I(4), DONE]]);
  const op = () => plan(s(), done).op;
  const data = (r: ReturnType<typeof applyOperation>, id: string): Issue =>
    (r.snapshot.issues.get(id) as { data: Issue }).data;

  test('writes the fields, cleans the properties and raises the version', () => {
    const r = applyOperation(s(), op(), ctx());
    const first = data(r, I(1));
    expect([first.type, first.state, first.blocked_by, first.paused_from, first.props]).toEqual([
      'decision',
      'todo',
      undefined,
      undefined,
      { other: 1 },
    ]);
    expect(r.snapshot.issues.get(I(1))?.body).toBe('Body');
    expect([data(r, I(3)).state, data(r, I(3)).paused_from, data(r, I(3)).props]).toEqual([
      'on_hold',
      'todo',
      undefined,
    ]);
    expect(data(r, I(4)).answer).toEqual({
      chosen: 'a',
      by: 'alice',
      reason: 'Der Report braucht beides.',
      at: '2026-12-01T10:00:00Z',
    });
    expect(r.snapshot.config.version).toBe(2);
    expect(r.changes.map((c) => c.path)).toContain('.backe/backlog.jsonc');
  });

  test('only admins migrate', () => {
    expect(reasonOf(catchErr(() => applyOperation(s(), op(), ctx('alice'))))).toBe('policy');
  });

  test('an operation that no longer fits the backlog is a precondition violation', () => {
    const stale: OpOf<'backlog.migrate'> = { ...op(), issues: op().issues.slice(1) };
    expect(reasonOf(catchErr(() => applyOperation(s(), stale, ctx())))).toBe('precondition');
  });

  test('is no batch operation', () => {
    const err = catchErr(() => applyBatch(s(), [op()], ctx()));
    expect([reasonOf(err), err.message]).toEqual([
      'schema',
      expect.stringContaining('backe backlog migrate'),
    ]);
  });
});
