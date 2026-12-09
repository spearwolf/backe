import {
  held,
  issue,
  mergeJob,
  order,
  planConfig,
  run,
  type SnapInput,
  snapshot,
  typedDecision,
} from '../../test/helpers/loop-arbitraries.ts';
import type { Issue } from '../core/schemas.ts';
import { setLocale } from '../i18n/locale.ts';
import { orderReportComment } from './backlog-texts.ts';
import { m as notifyText } from './notify.messages.ts';
import {
  buildOrderReport,
  type Hanging,
  hangingIds,
  type OrderReport,
  orderEnd,
} from './order-end.ts';

const A = 'bck-0000a';
const B = 'bck-0000b';
const C = 'bck-0000c';
const D = 'bck-0000d';
const X = 'bck-0000x';
const P = 'bck-0000p';

/** Eine Rückfrage eines Workers an den Menschen oder an `assignee` (`backstube.md §2.10.2`). */
function question(id: string, asker: string, assignee = 'spw'): Issue {
  return typedDecision(id, {
    assignee,
    creator: 'bs-w1',
    props: { 'backstube.asked_by': asker },
  });
}

/** Eine Eskalation: Entscheidung von `backstube` ohne `backstube.asked_by` (§2.7.4). */
function escalation(id: string): Issue {
  return typedDecision(id, { assignee: 'spw', creator: 'backstube' });
}

function end(i: SnapInput, touched: string[] = []) {
  const r = orderEnd(snapshot(i), planConfig(), new Set(touched), 1);
  return r.kind === 'stuck'
    ? { kind: r.kind, hanging: r.hanging.map((h) => [h.issue, h.kind]) }
    : { kind: r.kind };
}

describe('orderEnd without triage (triage: null)', () => {
  test('an issue blocked on an open question waits for the human: the order is stuck', () => {
    const s = snapshot({
      issues: [issue(A, { state: 'blocked', blocked_by: [D] })],
      blockers: [question(D, A, 'bs-triage')],
    });
    const r = orderEnd(s, planConfig({ triage: null }), new Set(), 1);
    expect(r.kind === 'stuck' && r.hanging.map((h) => [h.issue, h.kind, h.on])).toEqual([
      [A, 'decision', [D]],
    ]);
  });
});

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
      'blocked on an open question at the triage: it waits on the triage, not the human',
      {
        issues: [issue(A, { state: 'blocked', blocked_by: [D] })],
        blockers: [question(D, A, 'bs-triage')],
      },
      [],
      { kind: 'running' },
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
      'a split parent waits on parts that hang',
      {
        issues: [
          issue(P, { bs: { phase: 'close', status: 'done' } }),
          issue(A, { state: 'on_hold', parent: P }),
          issue(B, { parent: P, depends_on: [A] }),
        ],
      },
      [],
      {
        kind: 'stuck',
        hanging: [
          [P, 'waiting'],
          [A, 'on_hold'],
          [B, 'waiting'],
        ],
      },
    ],
    [
      'a split parent with a ready part',
      {
        issues: [
          issue(P, { bs: { phase: 'close', status: 'done' } }),
          issue(A, { state: 'on_hold', parent: P }),
          issue(B, { parent: P }),
        ],
      },
      [],
      { kind: 'running' },
    ],
    [
      'a child below a parent on hold',
      { issues: [issue(P, { state: 'on_hold' }), issue(A, { parent: P })] },
      [],
      {
        kind: 'stuck',
        hanging: [
          [P, 'on_hold'],
          [A, 'waiting'],
        ],
      },
    ],
    [
      'a cycle of depends_on and blocked_by',
      {
        issues: [
          issue(A, { depends_on: [B] }),
          issue(B, { state: 'blocked', blocked_by: [A], paused_from: 'todo' }),
        ],
      },
      [],
      {
        kind: 'stuck',
        hanging: [
          [A, 'waiting'],
          [B, 'waiting'],
        ],
      },
    ],
    [
      'a dependency in another order that hangs there',
      {
        issues: [issue(B, { depends_on: [X] }), issue(X, { state: 'on_hold' })],
        orderIssues: { 1: [B], 2: [X] },
      },
      [],
      { kind: 'stuck', hanging: [[B, 'waiting']] },
    ],
    [
      'a pending merge job parked behind an issue on hold',
      { issues: [issue(A, { state: 'on_hold' })], mergeJobs: [mergeJob(1, A, 'pending')] },
      [],
      { kind: 'stuck', hanging: [[A, 'on_hold']] },
    ],
    [
      'a pending merge job of a cancelled issue',
      {
        issues: [issue(A, { state: 'cancelled' }), issue(B, { state: 'done' })],
        mergeJobs: [mergeJob(1, A, 'pending')],
      },
      [],
      { kind: 'finished' },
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
      hanging: [{ issue: A, title: 'Fix it', kind: 'on_hold', reason: 'On hold', on: [] }],
    });
  });

  test('a waiting issue names what it waits for', () => {
    const r = orderEnd(
      snapshot({ issues: [issue(A, { state: 'on_hold' }), issue(B, { depends_on: [A] })] }),
      planConfig(),
      new Set(),
      1,
    );
    expect(r.kind === 'stuck' && r.hanging[1]).toMatchObject({
      reason: `Waiting for ${A}`,
      on: [A],
    });
  });

  test('a decision, a merge approval and an assignee name what they wait on', () => {
    const r = orderEnd(
      snapshot({
        issues: [
          issue(A, { state: 'blocked', blocked_by: [D], paused_from: 'todo' }),
          issue(B, { assignee: 'someone' }),
        ],
        blockers: [question(D, A)],
      }),
      planConfig(),
      new Set(),
      1,
    );
    expect(r.kind === 'stuck' && r.hanging.map((h) => [h.kind, h.on])).toEqual([
      ['decision', [D]],
      ['assigned', ['someone']],
    ]);
  });
});

describe('several open decisions of one issue', () => {
  test('stuck names all of them, so none shows up as merely assigned to the human', () => {
    const r = orderEnd(
      snapshot({
        issues: [issue(A, { state: 'blocked', blocked_by: [X, D], paused_from: 'todo' })],
        blockers: [question(D, A), question(X, A)],
      }),
      planConfig(),
      new Set(),
      1,
    );
    expect(r.kind === 'stuck' && r.hanging).toEqual([
      {
        issue: A,
        title: expect.any(String),
        kind: 'decision',
        reason: `Waiting for decision ${X}; Waiting for decision ${D}`,
        on: [X, D],
      },
    ]);
  });
});

describe('hangingIds', () => {
  const h = (ids: string[]) =>
    hangingIds(
      ids.map((id) => ({ issue: id, title: id, kind: 'on_hold', reason: 'On hold', on: [] })),
    );

  test('is the sorted set of issues, not their order or reasons', () => {
    expect(h([B, A, B])).toEqual([A, B]);
  });
});

describe('buildOrderReport', () => {
  const NOW = new Date('2026-06-01T10:14:30.000Z');
  const ord = { ...order(1), created_at: '2026-06-01T08:00:00.000Z' };
  const merged = (id: number, issueId: string, repo: string, sha: string, over = {}) =>
    mergeJob(id, issueId, 'merged', { repo, new_sha: sha, ...over });

  test('commits per repo, done without commit, dropped issues, questions and predecided', () => {
    const r = buildOrderReport({
      order: ord,
      scope: [
        issue(B, { state: 'done', title: 'Second', bs: { predecided: 2 } }),
        issue(A, { state: 'done', title: 'First', bs: { predecided: 3 } }),
        issue(D, { state: 'done', title: 'Docs parent' }),
        issue('bck-0000e', { state: 'done', title: 'No code' }),
        issue('bck-0000f', { state: 'cancelled', title: 'Dropped' }),
        issue('bck-0000g', { state: 'rejected', title: 'Refused' }),
        { ...question('bck-0000q', A), state: 'done' },
      ],
      questions: [
        { ...question('bck-0000q', A), state: 'done' },
        question('bck-0000r', B),
        question('bck-0000s', 'bck-0000z'),
      ],
      jobs: [
        merged(1, A, 'webapp', 'aaaaaaa1111'),
        merged(2, A, 'webapp', 'bbbbbbb2222'),
        merged(3, B, 'api', 'ccccccc3333'),
        merged(4, D, 'api', 'ddddddd4444', { kind: 'docs' }),
        mergeJob(5, 'bck-0000e', 'conflict', { repo: 'api' }),
        merged(6, 'bck-0000e', 'api', null as unknown as string, { new_sha: null }),
      ],
      sprintClosed: true,
      now: NOW,
    });
    expect(r).toEqual({
      order: 1,
      kind: 'sprint',
      ref: 's1',
      repos: [
        {
          repo: 'api',
          issues: [
            { issue: B, title: 'Second', commit: 'ccccccc3333' },
            { issue: D, title: 'Docs parent', commit: 'ddddddd4444' },
          ],
        },
        { repo: 'webapp', issues: [{ issue: A, title: 'First', commit: 'bbbbbbb2222' }] },
      ],
      without_commit: [{ issue: 'bck-0000e', title: 'No code' }],
      dropped: [
        { issue: 'bck-0000f', title: 'Dropped', state: 'cancelled' },
        { issue: 'bck-0000g', title: 'Refused', state: 'rejected' },
      ],
      questions: 2,
      triaged: 0,
      predecided: 5,
      duration_s: 8070,
      sprint_closed: true,
    });
  });

  test('questions the triage settled are questions, not work (backstube.md §2.10.3)', () => {
    const triaged = (id: string, state: Issue['state'], route: string): Issue =>
      typedDecision(id, {
        state,
        assignee: 'bs-triage',
        props: { 'backstube.asked_by': A, 'backstube.route': route },
      });
    const answered = triaged('bck-0000q', 'done', 'answered');
    const invalid = triaged('bck-0000r', 'rejected', 'invalid');
    const vetoed: Issue = {
      ...triaged('bck-0000s', 'done', 'escalated'),
      props: {
        'backstube.asked_by': A,
        'backstube.route': 'escalated',
        'backstube.vetoed': true,
      },
    };
    const r = buildOrderReport({
      order: ord,
      scope: [issue(A, { state: 'done', title: 'First' }), answered, invalid, vetoed],
      questions: [answered, invalid, vetoed],
      jobs: [merged(1, A, 'webapp', 'aaaaaaa1111')],
      sprintClosed: false,
      now: NOW,
    });
    expect(r).toMatchObject({ without_commit: [], dropped: [], questions: 3, triaged: 2 });
  });

  test('a revert commit is no merge commit of the issue', () => {
    const r = buildOrderReport({
      order: ord,
      scope: [issue(A, { state: 'done', title: 'First' })],
      questions: [],
      jobs: [
        merged(1, A, 'webapp', 'aaaaaaa1111'),
        merged(2, A, 'webapp', 'rrrrrrr9999', { kind: 'revert' }),
      ],
      sprintClosed: false,
      now: NOW,
    });
    expect(r.repos).toEqual([
      { repo: 'webapp', issues: [{ issue: A, title: 'First', commit: 'aaaaaaa1111' }] },
    ]);
  });

  test('an empty scope is an empty report', () => {
    expect(
      buildOrderReport({
        order: ord,
        scope: [],
        questions: [],
        jobs: [],
        sprintClosed: false,
        now: NOW,
      }),
    ).toMatchObject({ repos: [], without_commit: [], dropped: [], questions: 0, predecided: 0 });
  });
});

describe('report texts', () => {
  const report: OrderReport = {
    order: 1,
    kind: 'sprint',
    ref: 's1',
    repos: [{ repo: 'webapp', issues: [{ issue: A, title: 'First', commit: 'bbbbbbb2222' }] }],
    without_commit: [{ issue: 'bck-0000e', title: 'No code' }],
    dropped: [{ issue: 'bck-0000f', title: 'Dropped', state: 'cancelled' }],
    questions: 2,
    triaged: 0,
    predecided: 5,
    duration_s: 8070,
    sprint_closed: true,
  };
  const hang: Hanging[] = [
    { issue: A, title: 'Fix it', kind: 'on_hold', reason: 'On hold', on: [] },
  ];

  afterEach(() => setLocale('de'));

  test('the comment is fixed English text', () => {
    expect(orderReportComment(report)).toBe(
      [
        'Sprint s1 is done after 2 h 14 min.',
        '- bck-0000a First: merge commit webapp@bbbbbbb',
        '- bck-0000e No code: no merge commit',
        '- bck-0000f Dropped: cancelled',
        'Questions: 2; decided upfront: 5.',
        'The sprint is closed.',
      ].join('\n'),
    );
  });

  test('done in English is the comment', () => {
    setLocale('en');
    expect(notifyText.done(report)).toBe(orderReportComment(report));
  });

  test('done in German names the same facts', () => {
    const t = notifyText.done(report);
    expect(t).toContain('Sprint s1 ist fertig nach 2 h 14 min.');
    expect(t).toContain('- bck-0000a First: Merge-Commit webapp@bbbbbbb');
    expect(t).toContain('- bck-0000e No code: kein Merge-Commit');
    expect(t).toContain('- bck-0000f Dropped: cancelled');
    expect(t).toContain('Rückfragen: 2; vorab entschieden: 5.');
    expect(t).toContain('Der Sprint ist geschlossen.');
  });

  test('questions the triage decided are named apart, they never reached the human', () => {
    const r = { ...report, questions: 17, triaged: 3 };
    expect(orderReportComment(r)).toContain(
      'Questions: 17, 3 of them decided by the triage; decided upfront: 5.',
    );
    expect(notifyText.done(r)).toContain(
      'Rückfragen: 17, davon 3 von der Triage entschieden; vorab entschieden: 5.',
    );
  });

  test('a short order counts minutes only, an open sprint says nothing about closing', () => {
    setLocale('en');
    const t = notifyText.done({ ...report, duration_s: 59, sprint_closed: false, kind: 'project' });
    expect(t.split('\n')[0]).toBe('Project s1 is done after 0 min.');
    expect(t).not.toContain('closed');
  });

  test('stuck lists every hanging issue with its reason', () => {
    setLocale('en');
    expect(notifyText.stuck({ kind: 'issue', ref: A }, hang)).toBe(
      `Issue ${A} is stuck and waits for you:\n- ${A} »Fix it« (On hold)`,
    );
    setLocale('de');
    expect(notifyText.stuck({ kind: 'sprint', ref: 's1' }, hang)).toBe(
      `Sprint s1 hängt und wartet auf dich:\n- ${A} »Fix it« (angehalten)`,
    );
  });

  test('stuck in German names every reason in German', () => {
    const h = (kind: Hanging['kind'], on: string[]): Hanging => ({
      issue: A,
      title: 'T',
      kind,
      reason: 'x',
      on,
    });
    const reasons = [
      h('on_hold', []),
      h('decision', [D]),
      h('escalated', [D]),
      h('skip', []),
      h('assigned', ['spw']),
      h('waiting', [B, C]),
    ].map((x) => notifyText.stuck({ kind: 'sprint', ref: 's1' }, [x]).split('(')[1]);
    expect(reasons).toEqual([
      'angehalten)',
      `wartet auf die Entscheidung ${D})`,
      `wartet auf die Entscheidung ${D} der Backstube)`,
      'per backstube.skip ausgenommen)',
      'zugewiesen an spw)',
      `wartet auf ${B}, ${C})`,
    ]);
  });

  test('stuck leaves out a decision another hanging issue waits on', () => {
    const lines = notifyText
      .stuck({ kind: 'sprint', ref: 's1' }, [
        { issue: A, title: 'Fix it', kind: 'decision', reason: 'x', on: [D] },
        { issue: D, title: 'Which?', kind: 'assigned', reason: 'x', on: ['spw'] },
        { issue: B, title: 'Own', kind: 'assigned', reason: 'x', on: ['spw'] },
      ])
      .split('\n');
    expect(lines.slice(1).map((l) => l.split(' ')[1])).toEqual([A, B]);
  });
});
