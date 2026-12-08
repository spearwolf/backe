import { I, snap } from '../../test/helpers/snapshot.ts';
import { selectIssues } from './issue-query.ts';

const ids = (out: ReturnType<typeof selectIssues>) => out.map((e) => e.issue.id);

test('selectIssues keeps open issues by default and orders by rank', () => {
  const s = snap({
    issues: [
      { id: I(1), state: 'done', rank: 500 },
      { id: I(2), rank: 2000 },
      { id: I(3), rank: 1000 },
    ],
  });
  expect(ids(selectIssues(s, { filter: {} }))).toEqual([I(3), I(2)]);
  expect(ids(selectIssues(s, { filter: {}, states: 'all' }))).toEqual([I(1), I(3), I(2)]);
});

test('tree puts children under a parent that is in the set, else at the root', () => {
  const s = snap({
    projects: ['web', 'ops'],
    issues: [
      { id: I(1), rank: 1, projects: ['web'] },
      { id: I(2), rank: 2, parent: I(1), projects: ['web'] },
      { id: I(3), rank: 3, parent: I(1), projects: ['ops'] },
    ],
  });
  const all = selectIssues(s, { filter: {}, tree: true });
  expect(all.map((e) => [e.issue.id, e.depth])).toEqual([
    [I(1), 0],
    [I(2), 1],
    [I(3), 1],
  ]);
  const ops = selectIssues(s, { filter: { project: ['ops'] }, tree: true });
  expect(ops.map((e) => [e.issue.id, e.depth])).toEqual([[I(3), 0]]);
});

test("assignee 'none' keeps only unassigned issues", () => {
  const s = snap({ issues: [{ id: I(1), assignee: 'spw' }, { id: I(2) }] });
  expect(ids(selectIssues(s, { filter: {}, assignee: 'none' }))).toEqual([I(2)]);
  expect(ids(selectIssues(s, { filter: {}, assignee: 'spw' }))).toEqual([I(1)]);
});

test('text matches title or body, case-insensitive', () => {
  const s = snap({
    issues: [
      { id: I(1), title: 'Login bricht' },
      { id: I(2), title: 'Anderes' },
    ],
  });
  const second = s.issues.get(I(2));
  if (second === undefined) throw new Error('fixture without I(2)');
  const withBody = {
    ...s,
    issues: new Map(s.issues).set(I(2), { ...second, body: 'Trace: LOGIN' }),
  };
  expect(ids(selectIssues(withBody, { filter: {}, text: 'login' }))).toEqual([I(1), I(2)]);
});

test('openDeps marks dependencies that are missing or not settled', () => {
  const s = snap({
    issues: [
      { id: I(1), state: 'done' },
      { id: I(2), depends_on: [I(1)] },
      { id: I(3), depends_on: [I(2)] },
    ],
  });
  expect(selectIssues(s, { filter: {} }).map((e) => [e.issue.id, e.openDeps])).toEqual([
    [I(2), false],
    [I(3), true],
  ]);
});

test('bodyHits replace the body search, the title still matches', () => {
  const s = snap({
    issues: [
      { id: I(1), title: 'Zebra crossing', rank: 1 },
      { id: I(2), title: 'Other', rank: 2 },
      { id: I(3), title: 'Third', rank: 3 },
    ],
  });
  const withBody = { ...s, issues: new Map(s.issues) };
  const two = withBody.issues.get(I(2));
  if (two !== undefined) withBody.issues.set(I(2), { ...two, body: 'a zebra here' });
  const q = { filter: {}, states: 'all' as const, text: 'zebra' };
  expect(ids(selectIssues(withBody, q))).toEqual([I(1), I(2)]);
  expect(ids(selectIssues(withBody, { ...q, bodyHits: new Set([I(3)]) }))).toEqual([I(1), I(3)]);
});

describe('decisions: type and decided-by (rueckfragen.md §2.11.4)', () => {
  const decision = {
    options: [
      { key: 'a', title: 'A', consequence: '' },
      { key: 'b', title: 'B', consequence: '' },
    ],
  };
  const answered = (by: string) => ({
    type: 'decision' as const,
    decision,
    state: 'done' as const,
    answer: { chosen: 'a', by, at: '2026-12-08T10:00:00Z' },
  });
  const s = snap({
    users: ['bob'],
    issues: [
      { id: I(1), ...answered('spw') },
      { id: I(2), ...answered('claude-1') },
      { id: I(3), ...answered('bob') },
      { id: I(4), type: 'decision', decision },
      { id: I(5), state: 'done', props: { kind: 'decision', 'decision.chosen': 'a' } },
      { id: I(6), ...answered('gone') },
      { id: I(7) },
    ],
  });

  test('type decision keeps only typed decisions in the given states', () => {
    expect(ids(selectIssues(s, { filter: {}, type: 'decision' }))).toEqual([I(4)]);
    expect(ids(selectIssues(s, { filter: {}, type: 'decision', states: 'all' }))).toEqual([
      I(1),
      I(2),
      I(3),
      I(4),
      I(6),
    ]);
  });

  test('decided-by human and agent go by the kind of the answering identity, done only', () => {
    expect(ids(selectIssues(s, { filter: {}, decidedBy: 'human' }))).toEqual([I(1), I(3)]);
    expect(ids(selectIssues(s, { filter: {}, decidedBy: 'agent' }))).toEqual([I(2)]);
  });

  test('decided-by a handle matches answer.by exactly', () => {
    expect(ids(selectIssues(s, { filter: {}, decidedBy: 'spw' }))).toEqual([I(1)]);
    expect(ids(selectIssues(s, { filter: {}, decidedBy: 'sp' }))).toEqual([]);
    expect(ids(selectIssues(s, { filter: {}, decidedBy: 'gone' }))).toEqual([I(6)]);
  });

  test('explicit states go with decided-by, they do not replace done', () => {
    expect(ids(selectIssues(s, { filter: {}, decidedBy: 'human', states: ['todo'] }))).toEqual([]);
    expect(ids(selectIssues(s, { filter: {}, decidedBy: 'human', states: 'all' }))).toEqual([
      I(1),
      I(3),
    ]);
  });
});
