import {
  decision,
  held,
  issue,
  mergeJob,
  planConfig,
  run,
  type SnapInput,
  snapshot,
} from '../../test/helpers/loop-arbitraries.ts';
import type { Issue } from '../core/schemas.ts';
import { hangingHash, orderEnd } from './order-end.ts';

const A = 'bck-0000a';
const B = 'bck-0000b';
const D = 'bck-0000d';
const X = 'bck-0000x';

/** Eine Rückfrage eines Workers an den Menschen (`backstube.md §2.10.2`). */
function question(id: string, asker: string): Issue {
  return issue(id, {
    assignee: 'spw',
    creator: 'bs-w1',
    props: { kind: 'decision', 'backstube.asked_by': asker },
  });
}

/** Eine Eskalation: Entscheidung von `backstube` ohne `backstube.asked_by` (§2.7.4). */
function escalation(id: string): Issue {
  return issue(id, { assignee: 'spw', creator: 'backstube', props: { kind: 'decision' } });
}

function end(i: SnapInput, touched: string[] = []) {
  const r = orderEnd(snapshot(i), planConfig(), new Set(touched), 1);
  return r.kind === 'stuck'
    ? { kind: r.kind, hanging: r.hanging.map((h) => [h.issue, h.kind]) }
    : { kind: r.kind };
}

describe('orderEnd', () => {
  test.each<[string, SnapInput, string[], ReturnType<typeof end>]>([
    [
      'all settled, no runs, no jobs',
      {
        issues: [
          issue(A, { state: 'done' }),
          issue(B, { state: 'cancelled' }),
          issue(D, { state: 'rejected' }),
        ],
      },
      [],
      { kind: 'finished' },
    ],
    ['an empty scope', { orderIssues: { 1: [] } }, [], { kind: 'finished' }],
    [
      'all done, but a live run',
      { issues: [issue(A, { state: 'done' })], runs: [run(A)] },
      [],
      { kind: 'running' },
    ],
    [
      'all done, but a pending merge job',
      { issues: [issue(A, { state: 'done' })], mergeJobs: [mergeJob(1, A, 'pending')] },
      [],
      { kind: 'running' },
    ],
    ['a todo issue without obstacle', { issues: [issue(A)] }, [], { kind: 'running' }],
    [
      'on_hold',
      { issues: [issue(A, { state: 'on_hold' })] },
      [],
      { kind: 'stuck', hanging: [[A, 'on_hold']] },
    ],
    [
      'backstube.skip',
      { issues: [issue(A, { bs: { skip: true } })] },
      [],
      { kind: 'stuck', hanging: [[A, 'skip']] },
    ],
    [
      'assigned to the human',
      { issues: [issue(A, { state: 'in_progress', assignee: 'spw' })] },
      [],
      { kind: 'stuck', hanging: [[A, 'assigned']] },
    ],
    [
      'blocked on a question',
      {
        issues: [issue(A, { state: 'blocked', blocked_by: [D] })],
        blockers: [question(D, A)],
      },
      [],
      { kind: 'stuck', hanging: [[A, 'decision']] },
    ],
    [
      'blocked on an escalation',
      {
        issues: [held(A, {}, { state: 'blocked', blocked_by: [D] })],
        blockers: [escalation(D)],
      },
      [],
      { kind: 'stuck', hanging: [[A, 'escalated']] },
    ],
    [
      'blocked on a merge approval with a gated job',
      {
        issues: [held(A, { phase: 'merge' }, { state: 'blocked', blocked_by: [D] })],
        blockers: [decision(D, A)],
        mergeJobs: [mergeJob(1, A, 'gated')],
        gates: { 1: decision(D, A) },
      },
      [],
      { kind: 'stuck', hanging: [[A, 'merge_approval']] },
    ],
    [
      'a dependency on an issue on hold',
      { issues: [issue(A, { state: 'on_hold' }), issue(B, { depends_on: [A] })] },
      [],
      {
        kind: 'stuck',
        hanging: [
          [A, 'on_hold'],
          [B, 'waiting'],
        ],
      },
    ],
    [
      'a dependency outside the scope that no role holds',
      {
        issues: [issue(B, { depends_on: [X] }), issue(X)],
        orderIssues: { 1: [B] },
      },
      [],
      { kind: 'stuck', hanging: [[B, 'waiting']] },
    ],
    [
      'a dependency outside the scope that a slot holds',
      {
        issues: [issue(B, { depends_on: [X] }), held(X)],
        orderIssues: { 1: [B] },
      },
      [],
      { kind: 'running' },
    ],
    [
      'a dependency in another active order',
      {
        issues: [issue(B, { depends_on: [X] }), issue(X)],
        orderIssues: { 1: [B], 2: [X] },
      },
      [],
      { kind: 'running' },
    ],
    [
      'on_hold next to a live session',
      {
        issues: [issue(A, { state: 'on_hold' }), held(B, { status: 'running' })],
        runs: [run(B)],
      },
      [],
      { kind: 'running' },
    ],
    [
      'on_hold, but an earlier rule touched the issue',
      { issues: [issue(A, { state: 'on_hold' })] },
      [A],
      { kind: 'running' },
    ],
    [
      'stalled with budget left',
      { issues: [held(A, { status: 'stalled', phase: 'build' })] },
      [],
      { kind: 'running' },
    ],
  ])('%s', (_, input, touched, expected) => {
    expect(end(input, touched)).toEqual(expected);
  });

  test('a hanging issue carries title and reason', () => {
    const r = orderEnd(
      snapshot({ issues: [issue(A, { state: 'on_hold', title: 'Fix it' })] }),
      planConfig(),
      new Set(),
      1,
    );
    expect(r).toEqual({
      kind: 'stuck',
      hanging: [{ issue: A, title: 'Fix it', kind: 'on_hold', reason: 'On hold' }],
    });
  });

  test('a waiting issue names what it waits for', () => {
    const r = orderEnd(
      snapshot({ issues: [issue(A, { state: 'on_hold' }), issue(B, { depends_on: [A] })] }),
      planConfig(),
      new Set(),
      1,
    );
    expect(r.kind === 'stuck' && r.hanging[1]?.reason).toBe(`Waiting for ${A}`);
  });
});

describe('hangingHash', () => {
  const h = (ids: string[]) =>
    hangingHash(ids.map((id) => ({ issue: id, title: id, kind: 'on_hold', reason: 'On hold' })));

  test('depends on the set of issues, not on their order or reasons', () => {
    expect(h([A, B])).toBe(h([B, A]));
    expect(h([A, B])).not.toBe(h([A]));
    expect(h([A])).toMatch(/^[0-9a-f]{64}$/);
  });
});
