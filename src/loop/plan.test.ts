import {
  decision,
  failure,
  held,
  INSTANCE,
  issue,
  mergeJob,
  order,
  planConfig,
  planCtx,
  RECENT,
  run,
  STALE,
  snapshot,
  typedDecision,
} from '../../test/helpers/loop-arbitraries.ts';
import type { Issue } from '../core/schemas.ts';
import type { Action } from './actions.ts';
import { closePartStoppedText, docsChangesText, holdText } from './backlog-texts.ts';
import type { LoopConfig } from './config.ts';
import type { MergeJobRow, RunRow } from './db/tables.ts';
import { hangingIds } from './order-end.ts';
import { planTick } from './plan.ts';
import type { LoopSnapshot } from './snapshot.ts';

const A = 'bck-0000a';
const B = 'bck-0000b';

/** Der Planer ohne `expect`; das prüft der eigene Block am Ende. */
function plan(s: LoopSnapshot, cfg: LoopConfig = planConfig()): Action[] {
  return planTick(s, planCtx(cfg)).map(({ expect: _, ...a }) => a as Action);
}

const forIssue = (actions: Action[], id: string) =>
  actions.filter((a) => 'issue' in a && a.issue === id);
const kinds = (actions: Action[]) => actions.map((a) => a.kind);
const claims = (actions: Action[]) => actions.filter((a) => a.kind === 'claim');

describe('2.1 human first', () => {
  test('a session on on_hold is killed and nothing else happens to the issue', () => {
    const i = held(A, { status: 'running', phase: 'build' }, { state: 'on_hold' });
    const r = run(A);
    const actions = plan(snapshot({ issues: [i], runs: [r] }));
    expect(forIssue(actions, A)).toEqual([
      {
        rule: '2.1',
        kind: 'kill',
        issue: A,
        run: r.id,
        handle: 'h-bck-0000a',
        runStatus: 'killed',
      },
    ]);
  });

  test.each([
    ['cancelled', {}],
    ['rejected', {}],
    ['in_progress', { skip: true }],
  ] as const)('a session on %s %o is killed', (state, bs) => {
    const i = held(A, { status: 'running', ...bs }, { state });
    const actions = plan(snapshot({ issues: [i], runs: [run(A)] }));
    expect(kinds(forIssue(actions, A))).toEqual(['kill']);
    expect(forIssue(actions, A)[0]?.rule).toBe('2.1');
  });

  test('assignee changed by hand to spw kills the session', () => {
    const i = held(A, { status: 'running' }, { assignee: 'spw' });
    const actions = plan(snapshot({ issues: [i], runs: [run(A)] }));
    expect(forIssue(actions, A)).toMatchObject([
      { rule: '2.1', kind: 'kill', runStatus: 'killed' },
    ]);
  });

  test('a slot session whose issue moved to another slot is killed', () => {
    const i = held(A, { status: 'running' }, { assignee: 'bs-w2' });
    const actions = plan(snapshot({ issues: [i], runs: [run(A, { slot: 'bs-w1' })] }));
    expect(forIssue(actions, A)).toMatchObject([{ rule: '2.1', kind: 'kill' }]);
  });

  test('a session for an issue the snapshot no longer sees is killed', () => {
    const actions = plan(snapshot({ issues: [], runs: [run(A)] }));
    expect(forIssue(actions, A)).toMatchObject([{ rule: '2.1', kind: 'kill' }]);
  });

  test('a dead run of an issue the human took back is closed as killed', () => {
    for (const [i, r] of [
      [held(A, { status: 'running' }, { state: 'on_hold' }), run(A)],
      [held(A, { status: 'running' }, { state: 'cancelled' }), run(A, { handle: null })],
      [held(A, { status: 'running' }, { assignee: 'spw' }), run(A, { started_at: STALE })],
      [held(A, { status: 'running' }, { assignee: 'bs-w2' }), run(A)],
    ] as const) {
      expect(forIssue(plan(snapshot({ issues: [i], runs: [r], live: [] })), A)).toEqual([
        { rule: '2.1', kind: 'close_run', issue: A, run: r.id, runStatus: 'killed' },
      ]);
    }
  });

  test('a dead run of an issue the snapshot no longer sees is closed as killed', () => {
    const r = run(A);
    expect(forIssue(plan(snapshot({ issues: [], runs: [r], live: [] })), A)).toEqual([
      { rule: '2.1', kind: 'close_run', issue: A, run: r.id, runStatus: 'killed' },
    ]);
  });

  test('a dead run whose phase already settled is left to 2.2, even when overruled', () => {
    const i = held(A, { status: 'failed', phase: 'build' }, { state: 'on_hold' });
    const r = run(A);
    expect(forIssue(plan(snapshot({ issues: [i], runs: [r], live: [] })), A)).toEqual([
      { rule: '2.2', kind: 'close_run', issue: A, run: r.id, runStatus: 'failed', attempts: 1 },
    ]);
  });

  test('a phase that failed at the allowlist books no attempt (backstube.md §2.11.2)', () => {
    const i = held(A, { status: 'failed', phase: 'build' });
    const r = run(A);
    const s = snapshot({ issues: [i], runs: [r], live: [], denials: { [r.id]: ['npm test'] } });
    expect(forIssue(plan(s), A)).toEqual([
      { rule: '2.2', kind: 'close_run', issue: A, run: r.id, runStatus: 'failed' },
    ]);
  });

  test('it then neither restarts nor escalates until the allowlist allows the request', () => {
    const i = held(A, { status: 'failed', phase: 'build', attempts: 1 });
    const r = run(A, { status: 'failed', ended_at: RECENT });
    const s = snapshot({ issues: [i], runs: [r], live: [], denials: { [r.id]: ['npm test'] } });
    const narrow = planConfig({
      harnesses: { fake: { runtime: 'acp', command: ['fake'], allow: ['read'] } },
    });
    expect(forIssue(plan(s, narrow), A)).toEqual([]);
    const allowing = planConfig({
      harnesses: { fake: { runtime: 'acp', command: ['fake'], allow: ['execute:npm test'] } },
    });
    expect(kinds(forIssue(plan(s, allowing), A))).toEqual(['start_phase']);
  });

  test('backstube.phase set by hand while running overrules the run', () => {
    const i = held(A, { status: 'running', phase: 'review' });
    const r = run(A, { phase: 'build' });
    expect(forIssue(plan(snapshot({ issues: [i], runs: [r] })), A)).toEqual([
      { rule: '2.1', kind: 'kill', issue: A, run: r.id, handle: r.handle, runStatus: 'killed' },
    ]);
    expect(forIssue(plan(snapshot({ issues: [i], runs: [r], live: [] })), A)).toEqual([
      { rule: '2.1', kind: 'close_run', issue: A, run: r.id, runStatus: 'killed' },
    ]);
  });

  test('without backstube.phase, or once the phase settled, a differing run phase is no overrule', () => {
    const unset = held(A, { status: 'running' });
    expect(forIssue(plan(snapshot({ issues: [unset], runs: [run(A)] })), A)).toEqual([]);
    const settled = held(A, { status: 'done', phase: 'review' });
    expect(forIssue(plan(snapshot({ issues: [settled], runs: [run(A)] })), A)).toMatchObject([
      { rule: '2.2', kind: 'kill', runStatus: 'done' },
    ]);
  });

  test('a review session runs as the reviewer while the slot holds the issue: no kill', () => {
    const i = held(A, { status: 'running', phase: 'review' }, { state: 'review' });
    const r = run(A, { phase: 'review', slot: 'bs-review' });
    expect(forIssue(plan(snapshot({ issues: [i], runs: [r] })), A)).toEqual([]);
  });
});

describe('2.2 phase ended', () => {
  test.each(['done', 'failed', 'waiting'] as const)(
    'status %s with a live session → kill',
    (st) => {
      const i = held(
        A,
        { status: st, phase: 'build' },
        st === 'waiting' ? { state: 'blocked' } : {},
      );
      const r = run(A);
      expect(forIssue(plan(snapshot({ issues: [i], runs: [r] })), A)).toEqual([
        {
          rule: '2.2',
          kind: 'kill',
          issue: A,
          run: r.id,
          handle: 'h-bck-0000a',
          runStatus: st,
          ...(st === 'failed' ? { attempts: 1 } : {}),
        },
      ]);
    },
  );

  test.each(['done', 'failed', 'waiting'] as const)(
    'status %s with a dead run still on running → close_run',
    (st) => {
      const i = held(
        A,
        { status: st, phase: 'build', attempts: 0 },
        st === 'waiting' ? { state: 'blocked' } : {},
      );
      const r = run(A);
      expect(forIssue(plan(snapshot({ issues: [i], runs: [r], live: [] })), A)).toEqual([
        {
          rule: '2.2',
          kind: 'close_run',
          issue: A,
          run: r.id,
          runStatus: st,
          ...(st === 'failed' ? { attempts: 1 } : {}),
        },
      ]);
    },
  );

  test('a failure the worker reported consumes budget and escalates at limits.attempts', () => {
    const i = held(A, { status: 'failed', phase: 'build', attempts: 1 });
    expect(forIssue(plan(snapshot({ issues: [i], runs: [run(A)] })), A)).toEqual([
      {
        rule: '2.2',
        kind: 'kill',
        issue: A,
        run: 'bs-bck-0000a-build-1',
        handle: 'h-bck-0000a',
        runStatus: 'failed',
        attempts: 2,
      },
      { rule: '2.4', kind: 'escalate', issue: A, reason: 'attempts', count: 2, order: 1 },
    ]);
    const dead = snapshot({ issues: [i], runs: [run(A)], live: [] });
    expect(kinds(forIssue(plan(dead), A))).toEqual(['close_run', 'escalate']);
  });

  test('a failure is booked once: only the latest run carries attempts', () => {
    const i = held(A, { status: 'failed', phase: 'build', attempts: 0 });
    const older = run(A, { id: 'r1', started_at: '2026-06-01T10:10:00.000Z' });
    const latest = run(A, { id: 'r2' });
    const actions = forIssue(plan(snapshot({ issues: [i], runs: [older, latest], live: [] })), A);
    expect(actions).toEqual([
      { rule: '2.2', kind: 'close_run', issue: A, run: 'r1', runStatus: 'failed' },
      { rule: '2.2', kind: 'close_run', issue: A, run: 'r2', runStatus: 'failed', attempts: 1 },
    ]);
  });

  test('a run that never spawned is closed without booking a failure', () => {
    // Absturz zwischen `insertRun` und Backlog-Write: `failed` stammt noch vom vorigen Run.
    const i = held(A, { status: 'failed', phase: 'build', attempts: 1 });
    const previous = run(A, { id: 'r1', status: 'failed', started_at: STALE });
    const orphan = run(A, { id: 'r2', handle: null });
    const actions = forIssue(
      plan(snapshot({ issues: [i], runs: [previous, orphan], live: [] })),
      A,
    );
    expect(actions[0]).toEqual({
      rule: '2.2',
      kind: 'close_run',
      issue: A,
      run: 'r2',
      runStatus: 'failed',
    });
  });

  test('a stale run whose phase already settled is closed, not restarted', () => {
    const i = held(A, { status: 'done', phase: 'review' });
    const r = run(A, { started_at: STALE });
    expect(forIssue(plan(snapshot({ issues: [i], runs: [r], live: [] })), A)).toEqual([
      { rule: '2.2', kind: 'close_run', issue: A, run: r.id, runStatus: 'done' },
    ]);
  });

  test('status running with a live session → nothing', () => {
    const i = held(A, { status: 'running', phase: 'build' });
    expect(forIssue(plan(snapshot({ issues: [i], runs: [run(A)] })), A)).toEqual([]);
  });
});

describe('2.8 restart of the Backstube', () => {
  test('a run of an earlier instance restarts the phase, no book_crash', () => {
    const i = held(A, { status: 'running', phase: 'build', attempts: 1 });
    const r = run(A, { started_at: STALE, handle: null });
    const actions = forIssue(plan(snapshot({ issues: [i], runs: [r] })), A);
    expect(actions).toMatchObject([
      {
        rule: '2.8',
        kind: 'restart',
        issue: A,
        run: r.id,
        slot: 'bs-w1',
        plan: { phase: { name: 'build' } },
      },
    ]);
    expect(kinds(actions)).not.toContain('book_crash');
  });

  test('a stale review run restarts as the reviewer', () => {
    const i = held(A, { status: 'running', phase: 'review' }, { state: 'review' });
    const r = run(A, { phase: 'review', slot: 'bs-review', started_at: STALE });
    expect(forIssue(plan(snapshot({ issues: [i], runs: [r], live: [] })), A)).toMatchObject([
      { rule: '2.8', kind: 'restart', slot: 'bs-review' },
    ]);
  });

  test('a run of this instance without handle never spawned: restart, no book_crash', () => {
    const i = held(A, { status: 'running', phase: 'build', attempts: 1 });
    const r = run(A, { handle: null });
    const actions = forIssue(plan(snapshot({ issues: [i], runs: [r], live: [] })), A);
    expect(actions).toMatchObject([{ rule: '2.8', kind: 'restart', issue: A, run: r.id }]);
  });

  describe('runs that never spawned, started by this instance', () => {
    const LATER = '2026-06-01T11:45:00.000Z';
    const unspawned = (n: number, over: Partial<Parameters<typeof run>[1]> = {}) =>
      run(A, { id: `bs-${A}-build-${n}`, handle: null, ...over });

    test('as many in a row as limits.attempts → book_crash by 2.8 instead of restart', () => {
      const i = held(A, { status: 'running', phase: 'build', attempts: 0 });
      const runs = [unspawned(1, { status: 'killed' }), unspawned(2, { started_at: LATER })];
      const actions = forIssue(plan(snapshot({ issues: [i], runs, live: [] })), A);
      expect(actions).toEqual([
        { rule: '2.8', kind: 'book_crash', issue: A, run: runs[1]?.id, attempts: 1 },
      ]);
    });

    test('with the budget used up the booking escalates in the same tick', () => {
      const i = held(A, { status: 'running', phase: 'build', attempts: 1 });
      const runs = [unspawned(1, { status: 'killed' }), unspawned(2, { started_at: LATER })];
      const actions = forIssue(plan(snapshot({ issues: [i], runs, live: [] })), A);
      expect(actions.map((a) => `${a.rule} ${a.kind}`)).toEqual(['2.8 book_crash', '2.4 escalate']);
    });

    test('fewer than limits.attempts in a row → restart', () => {
      const i = held(A, { status: 'running', phase: 'build' });
      const runs = [
        unspawned(1, { status: 'killed' }),
        unspawned(2, { status: 'failed', started_at: '2026-06-01T11:40:00.000Z' }),
        unspawned(3, { started_at: LATER }),
      ];
      expect(forIssue(plan(snapshot({ issues: [i], runs, live: [] })), A)).toMatchObject([
        { rule: '2.8', kind: 'restart', run: runs[2]?.id },
      ]);
    });

    test('runs of an earlier instance or of another phase do not count', () => {
      const i = held(A, { status: 'running', phase: 'build' });
      const earlier = [
        unspawned(1, { status: 'killed', started_at: STALE }),
        unspawned(2, { started_at: LATER }),
      ];
      const otherPhase = [
        unspawned(1, { status: 'killed', phase: 'spec' }),
        unspawned(2, { started_at: LATER }),
      ];
      for (const runs of [earlier, otherPhase]) {
        expect(forIssue(plan(snapshot({ issues: [i], runs, live: [] })), A)).toMatchObject([
          { rule: '2.8', kind: 'restart' },
        ]);
      }
    });
  });

  test('a dead run of this instance is a crash, not a restart', () => {
    const i = held(A, { status: 'running', phase: 'build' });
    const r = run(A);
    expect(kinds(forIssue(plan(snapshot({ issues: [i], runs: [r], live: [] })), A))).toEqual([
      'book_crash',
    ]);
  });

  test('a busy slot defers the restart without booking a crash', () => {
    const i = held(A, { status: 'running', phase: 'build' });
    const other = held(B, { status: 'running', phase: 'build' });
    const runs = [run(A, { started_at: STALE }), run(B)];
    const actions = plan(snapshot({ issues: [i, other], runs, live: [runs[1]?.id as string] }));
    expect(forIssue(actions, A)).toEqual([]);
  });

  test('an unknown phase on restart → reset_phase, which closes the stale run', () => {
    const i = held(A, { status: 'running', phase: 'bogus' });
    const r = run(A, { phase: 'bogus', started_at: STALE });
    expect(forIssue(plan(snapshot({ issues: [i], runs: [r], live: [] })), A)).toMatchObject([
      { rule: '2.8', kind: 'reset_phase', from: 'bogus', to: 'build', run: r.id },
    ]);
  });

  describe('the latest run was ended by 2.1 and the issue is back with a slot', () => {
    const killed = (over: Partial<Parameters<typeof run>[1]> = {}) =>
      run(A, { status: 'killed', ended_at: RECENT, ...over });

    test('the phase restarts like 2.8, without booking an attempt', () => {
      const i = held(A, { status: 'running', phase: 'build', attempts: 1 });
      const r = killed();
      const actions = forIssue(plan(snapshot({ issues: [i], runs: [r] })), A);
      expect(actions).toMatchObject([
        { rule: '2.8', kind: 'restart', issue: A, run: r.id, plan: { phase: { name: 'build' } } },
      ]);
    });

    test('a busy slot defers the restart, still without a crash', () => {
      const i = held(A, { status: 'running', phase: 'build' });
      const other = held(B, { status: 'running', phase: 'build' });
      const runs = [killed(), run(B)];
      expect(forIssue(plan(snapshot({ issues: [i, other], runs })), A)).toEqual([]);
    });

    test('a killed run that never spawned is no such run: book_crash', () => {
      const i = held(A, { status: 'running', phase: 'build' });
      expect(
        kinds(forIssue(plan(snapshot({ issues: [i], runs: [killed({ handle: null })] })), A)),
      ).toEqual(['book_crash']);
    });
  });

  test('a stale run in the merge phase re-enqueues the merge unless a job is open', () => {
    const i = held(A, { status: 'running', phase: 'merge' }, { state: 'review' });
    const r = run(A, { phase: 'merge', started_at: STALE });
    expect(forIssue(plan(snapshot({ issues: [i], runs: [r], live: [] })), A)).toEqual([
      { rule: '2.8', kind: 'enqueue_merge', issue: A },
    ]);
    const open = snapshot({
      issues: [i],
      runs: [r],
      live: [],
      mergeJobs: [mergeJob(1, A, 'pending')],
    });
    // Kein zweiter Job; den offenen startet die Queue.
    expect(forIssue(plan(open), A)).toEqual([{ rule: '3.3', kind: 'start_job', job: 1, issue: A }]);
  });
});

describe('2.3 crash', () => {
  test('running without a session → book_crash with attempts + 1', () => {
    const i = held(A, { status: 'running', phase: 'build', attempts: 0 });
    const r = run(A);
    expect(forIssue(plan(snapshot({ issues: [i], runs: [r], live: [] })), A)).toEqual([
      { rule: '2.3', kind: 'book_crash', issue: A, run: r.id, attempts: 1 },
    ]);
  });

  test('running without any run → book_crash without run', () => {
    const i = held(A, { status: 'running', phase: 'build', attempts: 0 });
    expect(forIssue(plan(snapshot({ issues: [i] })), A)).toEqual([
      { rule: '2.3', kind: 'book_crash', issue: A, attempts: 1 },
    ]);
  });

  test('an issue no slot holds is not booked', () => {
    const i = held(A, { status: 'running' }, { state: 'todo' });
    expect(forIssue(plan(snapshot({ issues: [i] })), A)).toEqual([]);
  });
});

describe('2.4 budget', () => {
  test('failed with exhausted attempts → escalate, no start', () => {
    const i = held(A, { status: 'failed', phase: 'build', attempts: 2 });
    expect(
      forIssue(plan(snapshot({ issues: [i], runs: [run(A, { status: 'failed' })] })), A),
    ).toEqual([
      { rule: '2.4', kind: 'escalate', issue: A, reason: 'attempts', count: 2, order: 1 },
    ]);
  });

  test('stalled with exhausted attempts → escalate', () => {
    const i = held(A, { status: 'stalled', phase: 'build', attempts: 2 });
    expect(kinds(forIssue(plan(snapshot({ issues: [i] })), A))).toEqual(['escalate']);
  });

  test('a book_crash of this tick that exhausts the budget escalates in the same tick', () => {
    const i = held(A, { status: 'running', phase: 'build', attempts: 1 });
    expect(forIssue(plan(snapshot({ issues: [i] })), A)).toEqual([
      { rule: '2.3', kind: 'book_crash', issue: A, attempts: 2 },
      { rule: '2.4', kind: 'escalate', issue: A, reason: 'attempts', count: 2, order: 1 },
    ]);
  });

  const afterChanges = (round: number) =>
    snapshot({
      issues: [held(A, { status: 'done', phase: 'build', round })],
      runs: [
        run(A, { id: 'r1', status: 'done', started_at: '2026-06-01T10:10:00.000Z' }),
        run(A, { id: 'r2', phase: 'review', slot: 'bs-review', status: 'done' }),
      ],
    });

  test('the rejection that would raise round to review_rounds escalates instead of a build', () => {
    expect(forIssue(plan(afterChanges(2)), A)).toEqual([
      { rule: '2.4', kind: 'escalate', issue: A, reason: 'review_rounds', count: 3, order: 1 },
    ]);
  });

  test('below the round limit the build starts with bumpRound', () => {
    expect(forIssue(plan(afterChanges(1)), A)).toMatchObject([
      {
        rule: '3.1',
        kind: 'start_phase',
        plan: { phase: { name: 'build' } },
        bumpRound: true,
        resetAttempts: true,
      },
    ]);
  });
});

describe('2.5 unblocked', () => {
  const blocked = (bs: Record<string, string | number> = {}) =>
    issue(A, { state: 'blocked', assignee: 'bs-w1', blocked_by: ['bck-0000x'], bs });

  test('an ordinary blocker → resume without resets', () => {
    const s = snapshot({
      issues: [blocked()],
      unblockable: [A],
      blockers: [issue('bck-0000x', { state: 'done' })],
    });
    expect(forIssue(plan(s), A)).toEqual([
      {
        rule: '2.5',
        kind: 'resume',
        issue: A,
        resetAttempts: false,
        resetRound: false,
        clearWaiting: false,
      },
    ]);
  });

  test('an answered escalation for attempts resets attempts only', () => {
    const s = snapshot({
      issues: [blocked({ status: 'failed', phase: 'build', attempts: 2 })],
      unblockable: [A],
      blockers: [issue('bck-0000x', { state: 'done', creator: 'backstube' })],
    });
    expect(forIssue(plan(s), A)).toMatchObject([
      { kind: 'resume', resetAttempts: true, resetRound: false },
    ]);
  });

  test('an answered escalation for review rounds resets the round too', () => {
    const s = snapshot({
      issues: [blocked({ status: 'done', phase: 'build', round: 2 })],
      runs: [run(A, { phase: 'review', slot: 'bs-review', status: 'done' })],
      unblockable: [A],
      blockers: [issue('bck-0000x', { state: 'done', creator: 'backstube' })],
    });
    expect(forIssue(plan(s), A)).toMatchObject([
      { kind: 'resume', resetAttempts: true, resetRound: true },
    ]);
  });

  test('an escalation answered with hold puts the issue on hold with reset counters', () => {
    const s = snapshot({
      issues: [blocked({ status: 'failed', phase: 'build', attempts: 2 })],
      unblockable: [A],
      blockers: [typedDecision('bck-0000x', { creator: 'backstube', chosen: 'hold' })],
    });
    expect(forIssue(plan(s), A)).toMatchObject([
      { kind: 'resume', resetAttempts: true, hold: 'bck-0000x' },
    ]);
  });

  test('a cancelled decision of the Backstube is no answer: no reset', () => {
    const s = snapshot({
      issues: [blocked({ status: 'failed', attempts: 2 })],
      unblockable: [A],
      blockers: [issue('bck-0000x', { state: 'cancelled', creator: 'backstube' })],
    });
    expect(forIssue(plan(s), A)).toMatchObject([{ kind: 'resume', resetAttempts: false }]);
  });

  test('blocked waiting issue with an open decision gets nothing', () => {
    const s = snapshot({
      issues: [blocked({ status: 'waiting', phase: 'build' })],
      blockers: [issue('bck-0000x', { state: 'todo', creator: 'backstube' })],
    });
    expect(forIssue(plan(s), A)).toEqual([]);
  });

  test('unblockable waiting issue is resumed with clearWaiting', () => {
    const s = snapshot({
      issues: [blocked({ status: 'waiting', phase: 'build' })],
      unblockable: [A],
      blockers: [issue('bck-0000x', { state: 'done', creator: 'backstube' })],
    });
    expect(forIssue(plan(s), A)).toEqual([
      {
        rule: '2.5',
        kind: 'resume',
        issue: A,
        resetAttempts: true,
        resetRound: false,
        clearWaiting: true,
      },
    ]);
  });

  test('after resume without status the same phase starts in the same slot without resetAttempts', () => {
    const i = held(A, { phase: 'build' });
    const r = run(A, { phase: 'build', status: 'waiting', handle: 'h' });
    expect(forIssue(plan(snapshot({ issues: [i], runs: [r], live: [] })), A)).toMatchObject([
      {
        rule: '3.1',
        kind: 'start_phase',
        slot: 'bs-w1',
        plan: { phase: { name: 'build' } },
        resetAttempts: false,
        bumpRound: false,
      },
    ]);
  });

  test('waiting on an issue that is not blocked closes the run as failed and books an attempt', () => {
    const i = held(A, { status: 'waiting', phase: 'build', attempts: 0 });
    const r = run(A);
    expect(forIssue(plan(snapshot({ issues: [i], runs: [r] })), A)).toMatchObject([
      { rule: '2.2', kind: 'kill', runStatus: 'failed', attempts: 1, failWaiting: true },
    ]);
    expect(forIssue(plan(snapshot({ issues: [i], runs: [r], live: [] })), A)).toMatchObject([
      { rule: '2.2', kind: 'close_run', runStatus: 'failed', attempts: 1, failWaiting: true },
    ]);
  });

  test('waiting on a blocked issue closes the run as waiting without a failure', () => {
    const i = held(A, { status: 'waiting', phase: 'build' }, { state: 'blocked' });
    const r = run(A);
    expect(forIssue(plan(snapshot({ issues: [i], runs: [r], live: [] })), A)).toEqual([
      { rule: '2.2', kind: 'close_run', issue: A, run: r.id, runStatus: 'waiting' },
    ]);
  });

  test('a slot-assigned issue outside every order is resumed', () => {
    const s = snapshot({ issues: [blocked()], orderIssues: { 1: [] }, unblockable: [A] });
    expect(kinds(forIssue(plan(s), A))).toEqual(['resume']);
  });

  test('outside every order and not assigned to a slot → no resume', () => {
    const i = issue(A, { state: 'blocked', assignee: 'spw', blocked_by: ['bck-0000x'] });
    const s = snapshot({ issues: [i], orderIssues: { 1: [] }, unblockable: [A] });
    expect(forIssue(plan(s), A)).toEqual([]);
  });
});

describe('2.7 timeout', () => {
  const cfg = (min: number) => planConfig({ limits: { phase_timeout_min: min } });
  const s = (phase: string) =>
    snapshot({
      issues: [held(A, { status: 'running', phase: 'build', attempts: 1 })],
      runs: [run(A, { phase, started_at: RECENT })],
    });

  test('a session at its timeout → stall with attempts + 1', () => {
    expect(forIssue(plan(s('build'), cfg(30)), A)).toEqual([
      {
        rule: '2.7',
        kind: 'stall',
        issue: A,
        run: 'bs-bck-0000a-build-1',
        handle: 'h-bck-0000a',
        attempts: 2,
        order: 1,
      },
    ]);
  });

  test('a younger session never stalls', () => {
    expect(forIssue(plan(s('build'), cfg(31)), A)).toEqual([]);
  });
});

describe('2.12 question open (backstube.md §2.9.3, §2.10.1)', () => {
  const D1 = 'bck-0000x';
  const D2 = 'bck-0000y';
  const blocked = (by: string[], over: Partial<Issue> = {}) =>
    issue(A, { state: 'blocked', assignee: 'bs-w1', blocked_by: by, ...over });
  const asked = (id: string) => decision(id, A);
  const escalation = (id: string) =>
    typedDecision(id, { title: 'stuck', assignee: 'spw', creator: 'backstube', state: 'todo' });
  const twelve = (s: LoopSnapshot) => forIssue(plan(s), A).filter((a) => a.rule === '2.12');

  test('blocked issue with open decisions not in askSeen is announced with notify', () => {
    const s = snapshot({ issues: [blocked([D2, D1])], blockers: [asked(D1), asked(D2)] });
    expect(forIssue(plan(s), A)).toEqual([
      {
        rule: '2.12',
        kind: 'announce_questions',
        issue: A,
        decisions: [D1, D2],
        notify: true,
        order: 1,
      },
    ]);
  });

  test('nothing when askSeen already covers every open decision', () => {
    const s = snapshot({
      issues: [blocked([D1, D2])],
      blockers: [asked(D1), asked(D2)],
      askSeen: { [A]: [D1, D2] },
    });
    expect(twelve(s)).toEqual([]);
  });

  test('a new asked_by decision next to an announced bundle is announced again', () => {
    const s = snapshot({
      issues: [blocked([D1, D2])],
      blockers: [asked(D1), asked(D2)],
      askSeen: { [A]: [D1] },
    });
    expect(twelve(s)).toEqual([
      {
        rule: '2.12',
        kind: 'announce_questions',
        issue: A,
        decisions: [D1, D2],
        notify: true,
        order: 1,
      },
    ]);
  });

  test('an escalation alone is recorded without notify', () => {
    const s = snapshot({ issues: [blocked([D1])], blockers: [escalation(D1)] });
    expect(twelve(s)).toEqual([
      {
        rule: '2.12',
        kind: 'announce_questions',
        issue: A,
        decisions: [D1],
        notify: false,
        order: 1,
      },
    ]);
  });

  test('a proposal approval of the Backstube is a decision and notifies (backstube.md §2.5.7)', () => {
    const approval = typedDecision(D1, {
      title: 'Approve proposal docs/proposals/x.md?',
      assignee: 'spw',
      creator: 'backstube',
      state: 'todo',
      props: { 'backstube.proposal': 'docs/proposals/x.md' },
    });
    const s = snapshot({ issues: [blocked([D1])], blockers: [approval] });
    expect(twelve(s)).toMatchObject([{ decisions: [D1], notify: true }]);
  });

  test('a new escalation next to an announced question does not notify', () => {
    const s = snapshot({
      issues: [blocked([D1, D2])],
      blockers: [asked(D1), escalation(D2)],
      askSeen: { [A]: [D1] },
    });
    expect(twelve(s)).toMatchObject([{ decisions: [D1, D2], notify: false, order: 1 }]);
  });

  test('one of two decisions answered: nothing', () => {
    const s = snapshot({
      issues: [blocked([D1, D2])],
      blockers: [decision(D1, A, 'done'), asked(D2)],
      askSeen: { [A]: [D1, D2] },
    });
    expect(twelve(s)).toEqual([]);
  });

  test('decisions that are not open do not count', () => {
    const other = issue('bck-0000z', { ...asked('bck-0000z'), assignee: 'alice' });
    const task = issue('bck-0000w', { state: 'todo', assignee: 'spw' });
    const s = snapshot({
      issues: [blocked([D1, 'bck-0000z', 'bck-0000w', 'bck-0000v'])],
      blockers: [decision(D1, A, 'cancelled'), other, task],
    });
    expect(twelve(s)).toEqual([]);
  });

  test('issue no longer blocked with an askSeen entry is forgotten', () => {
    const s = snapshot({ issues: [held(A)], askSeen: { [A]: [D1] } });
    expect(forIssue(plan(s), A)).toEqual([{ rule: '2.12', kind: 'forget_questions', issue: A }]);
  });

  test('a blocked issue without an askSeen entry and without decisions is not forgotten', () => {
    expect(twelve(snapshot({ issues: [blocked([])] }))).toEqual([]);
  });

  test('issues outside orders and roles are ignored', () => {
    const outside = blocked([D1], { assignee: 'spw' });
    const s = snapshot({
      issues: [outside, held(B)],
      orderIssues: { 1: [] },
      blockers: [asked(D1)],
      askSeen: { [B]: [D1] },
    });
    expect(plan(s).filter((a) => a.rule === '2.12' && 'issue' in a && a.issue === A)).toEqual([]);
    expect(forIssue(plan(s), B).filter((a) => a.rule === '2.12')).toMatchObject([
      { kind: 'forget_questions' },
    ]);
  });

  test('a slot issue outside any order is announced without an order', () => {
    const s = snapshot({ issues: [blocked([D1])], orderIssues: { 1: [] }, blockers: [asked(D1)] });
    expect(twelve(s)).toEqual([
      { rule: '2.12', kind: 'announce_questions', issue: A, decisions: [D1], notify: true },
    ]);
  });

  test('a skipped issue is ignored like in 2.5', () => {
    const s = snapshot({
      issues: [blocked([D1], { props: { 'backstube.skip': true } })],
      blockers: [asked(D1)],
    });
    expect(twelve(s)).toEqual([]);
  });

  test('an issue another rule already acts on is left alone', () => {
    const s = snapshot({
      issues: [blocked([D1])],
      unblockable: [A],
      blockers: [decision(D1, A, 'done')],
      askSeen: { [A]: [D1] },
    });
    expect(kinds(forIssue(plan(s), A))).toEqual(['resume']);
  });

  test('under the emergency brake it still announces', () => {
    const s = snapshot({
      issues: [blocked([D1])],
      blockers: [asked(D1)],
      paused: { all: true },
    });
    expect(twelve(s)).toHaveLength(1);
  });
});

describe('2.9 merge job abandoned', () => {
  test('a running job without an active strand → requeue', () => {
    const s = snapshot({
      mergeJobs: [mergeJob(1, A, 'running'), mergeJob(2, B, 'running'), mergeJob(3, B, 'pending')],
      activeJobs: [2],
    });
    expect(plan(s).filter((a) => a.kind === 'requeue_job')).toEqual([
      { rule: '2.9', kind: 'requeue_job', job: 1 },
    ]);
  });
});

describe('3.1 continue', () => {
  test('a held issue without status starts its current phase', () => {
    const actions = forIssue(plan(snapshot({ issues: [held(A)] })), A);
    expect(actions).toMatchObject([
      {
        rule: '3.1',
        kind: 'start_phase',
        slot: 'bs-w1',
        plan: { workflow: 'direct', phase: { name: 'build' }, harness: 'fake' },
        resetAttempts: true,
        bumpRound: false,
      },
    ]);
  });

  test('phase set to review by hand, status done → start review as the reviewer', () => {
    const i = held(A, { status: 'done', phase: 'review' });
    expect(
      forIssue(plan(snapshot({ issues: [i], runs: [run(A, { status: 'done' })] })), A),
    ).toMatchObject([
      {
        rule: '3.1',
        kind: 'start_phase',
        slot: 'bs-review',
        plan: { phase: { name: 'review' } },
        resetAttempts: true,
        bumpRound: false,
      },
    ]);
  });

  test('failed with remaining budget → the same phase, attempts kept', () => {
    const i = held(A, { status: 'failed', phase: 'build', attempts: 1 });
    expect(
      forIssue(plan(snapshot({ issues: [i], runs: [run(A, { status: 'failed' })] })), A),
    ).toMatchObject([
      { kind: 'start_phase', plan: { phase: { name: 'build' } }, resetAttempts: false },
    ]);
  });

  test('a busy reviewer leaves the review waiting', () => {
    const i = held(A, { status: 'done', phase: 'review' }, { state: 'review' });
    const other = held(
      B,
      { status: 'running', phase: 'review' },
      { state: 'review', assignee: 'bs-w2' },
    );
    const r = run(B, { phase: 'review', slot: 'bs-review' });
    expect(forIssue(plan(snapshot({ issues: [i, other], runs: [r] })), A)).toEqual([]);
  });

  test('two reviews compete: only one starts', () => {
    const a = held(A, { status: 'done', phase: 'review' }, { state: 'review' });
    const b = held(B, { status: 'done', phase: 'review' }, { state: 'review', assignee: 'bs-w2' });
    expect(plan(snapshot({ issues: [a, b] })).filter((x) => x.kind === 'start_phase')).toHaveLength(
      1,
    );
  });

  test('phase merge → enqueue_merge, unless a job is open', () => {
    const i = held(A, { status: 'done', phase: 'merge' }, { state: 'review' });
    expect(forIssue(plan(snapshot({ issues: [i] })), A)).toEqual([
      { rule: '3.1', kind: 'enqueue_merge', issue: A },
    ]);
    const open = snapshot({
      issues: [i],
      mergeJobs: [mergeJob(1, A, 'running')],
      activeJobs: [1],
    });
    expect(forIssue(plan(open), A)).toEqual([]);
    const settled = snapshot({ issues: [i], mergeJobs: [mergeJob(1, A, 'merged')] });
    expect(kinds(forIssue(plan(settled), A))).toEqual(['enqueue_merge']);
  });

  test('an unknown workflow → hold with the reason text', () => {
    const i = held(A, { workflow: 'nope' });
    const reason = holdText({
      code: 'unknown_workflow',
      detail: { workflow: 'nope', known: 'superpowers, direct, task' },
    });
    expect(forIssue(plan(snapshot({ issues: [i] })), A)).toEqual([
      { rule: '3.1', kind: 'hold', issue: A, reason },
    ]);
  });

  test('a phase unknown to the new workflow is reset to its first phase', () => {
    const i = held(A, { workflow: 'direct', phase: 'spec', status: 'failed', attempts: 1 });
    expect(forIssue(plan(snapshot({ issues: [i] })), A)).toMatchObject([
      { rule: '3.1', kind: 'reset_phase', issue: A, from: 'spec', to: 'build', workflow: 'direct' },
    ]);
  });

  test('status done with skip → nothing', () => {
    const i = held(A, { status: 'done', phase: 'build', skip: true });
    expect(forIssue(plan(snapshot({ issues: [i] })), A)).toEqual([]);
  });

  test('status waiting on an in_progress issue without a run: the human resumed it, the phase restarts without an attempt', () => {
    const i = held(A, { status: 'waiting', phase: 'build', attempts: 0 });
    const r = run(A, { phase: 'build', status: 'waiting', handle: 'h' });
    expect(forIssue(plan(snapshot({ issues: [i], runs: [r], live: [] })), A)).toMatchObject([
      {
        rule: '3.1',
        kind: 'start_phase',
        slot: 'bs-w1',
        plan: { phase: { name: 'build' } },
        resetAttempts: false,
        bumpRound: false,
      },
    ]);
  });

  const manifest = { attachments: [{ name: 'split.json', file: 'split.json' }] };

  test('a done plan phase with split.json plans split instead of build', () => {
    const i = held(A, { workflow: 'superpowers', status: 'done', phase: 'build' }, manifest);
    const r = run(A, { phase: 'plan', status: 'done' });
    expect(forIssue(plan(snapshot({ issues: [i], runs: [r], live: [] })), A)).toEqual([
      { rule: '3.1', kind: 'split', issue: A, workflow: 'superpowers' },
    ]);
    // Ohne `done` ist der Anhang kein Ergebnis: Die Phase startet (und räumt ihn dabei ab).
    const failed = held(A, { workflow: 'superpowers', status: 'failed', phase: 'plan' }, manifest);
    expect(kinds(forIssue(plan(snapshot({ issues: [failed], runs: [r], live: [] })), A))).toEqual([
      'start_phase',
    ]);
  });

  test('split waits while a merge job is open', () => {
    const i = held(A, { workflow: 'superpowers', status: 'done', phase: 'build' }, manifest);
    const s = snapshot({ issues: [i], mergeJobs: [mergeJob(1, A, 'pending')] });
    expect(forIssue(plan(s), A).filter((a) => a.rule === '3.1')).toEqual([]);
  });

  test('no split on phase merge or integrate', () => {
    for (const phase of ['merge', 'integrate']) {
      const i = held(A, { workflow: 'superpowers', status: 'done', phase }, manifest);
      expect(kinds(forIssue(plan(snapshot({ issues: [i] })), A))).not.toContain('split');
    }
  });

  test('in the docs merge loop split.json belongs to the docs job: no split, the review starts', () => {
    const i = held(
      A,
      { workflow: 'superpowers', status: 'done', phase: 'review' },
      { ...manifest, state: 'review' },
    );
    for (const status of ['conflict', 'verify_failed'] as const) {
      const jobs = [mergeJob(1, A, 'merged'), mergeJob(2, A, status, { kind: 'docs' })];
      expect(forIssue(plan(snapshot({ issues: [i], mergeJobs: jobs })), A)).toMatchObject([
        {
          rule: '3.1',
          kind: 'start_phase',
          slot: 'bs-review',
          plan: { phase: { name: 'review' } },
        },
      ]);
    }
    // Ein älterer Doku-Job zählt nicht: Der jüngste Job entscheidet.
    const older = [mergeJob(1, A, 'merged', { kind: 'docs' }), mergeJob(2, A, 'merged')];
    expect(kinds(forIssue(plan(snapshot({ issues: [i], mergeJobs: older })), A))).toEqual([
      'split',
    ]);
    // Ein gemergter Doku-Job hat seinen Abschluss-Batch geschrieben: Ein neuer Plansatz teilt.
    const merged = [mergeJob(1, A, 'merged', { kind: 'docs' })];
    expect(kinds(forIssue(plan(snapshot({ issues: [i], mergeJobs: merged })), A))).toEqual([
      'split',
    ]);
  });

  test('"changes" in the docs merge loop holds the issue instead of starting a build', () => {
    const i = held(A, { workflow: 'superpowers', status: 'done', phase: 'build' }, manifest);
    for (const status of ['conflict', 'verify_failed'] as const) {
      const jobs = [mergeJob(1, A, status, { kind: 'docs' })];
      expect(forIssue(plan(snapshot({ issues: [i], mergeJobs: jobs })), A)).toEqual([
        { rule: '3.1', kind: 'hold', issue: A, reason: docsChangesText('build') },
      ]);
    }
    // Nach einem gemergten Doku-Job ist die Schleife zu Ende: Eine vom Menschen gesetzte Phase
    // startet wie jede andere.
    const after = held(A, { workflow: 'superpowers', status: 'done', phase: 'build' });
    const merged = [mergeJob(1, A, 'merged', { kind: 'docs' })];
    expect(kinds(forIssue(plan(snapshot({ issues: [after], mergeJobs: merged })), A))).toEqual([
      'start_phase',
    ]);
  });

  test('a split.json with an unknown workflow holds the issue like any start', () => {
    const i = held(A, { workflow: 'nope', status: 'done', phase: 'build' }, manifest);
    expect(forIssue(plan(snapshot({ issues: [i] })), A)).toMatchObject([
      { rule: '3.1', kind: 'hold' },
    ]);
  });

  test('the emergency brake holds the split', () => {
    const i = held(A, { workflow: 'superpowers', status: 'done', phase: 'build' }, manifest);
    const s = snapshot({ issues: [i], paused: { all: true, repos: [] } });
    expect(forIssue(plan(s), A)).toEqual([]);
  });

  test('the order of the issue picks the workflow', () => {
    const i = held(A, { phase: 'run' });
    const s = snapshot({ issues: [i], orders: [{ ...order(1), workflow: 'task' }] });
    expect(forIssue(plan(s), A)).toMatchObject([
      { kind: 'start_phase', plan: { workflow: 'task', workflowSource: 'order' } },
    ]);
  });
});

describe('3.1 one session per repo in mode repo', () => {
  const TASK = { workflow: 'task' };
  const taskIn = (id: string, repo: string, slot: string, extra: Record<string, string> = {}) =>
    held(id, { ...TASK, repo, ...extra }, { assignee: slot });
  const startsOf = (actions: Action[]) => actions.filter((a) => a.kind === 'start_phase');

  test('the second task issue of a repo waits while the first has a session', () => {
    const first = taskIn(A, 'webapp', 'bs-w1', { status: 'running' });
    const second = taskIn(B, 'webapp', 'bs-w2');
    const r = run(A, { phase: 'run', slot: 'bs-w1' });
    const s = snapshot({ issues: [first, second], runs: [r] });
    expect(forIssue(plan(s, planConfig({ slots: ['bs-w1', 'bs-w2'] })), B)).toEqual([]);
  });

  test('it starts in the tick after the session has ended', () => {
    const first = taskIn(A, 'webapp', 'bs-w1', { status: 'done', phase: 'run' });
    first.state = 'done';
    const second = taskIn(B, 'webapp', 'bs-w2');
    const ended = run(A, { phase: 'run', slot: 'bs-w1', status: 'done' });
    const s = snapshot({ issues: [first, second], runs: [ended] });
    expect(forIssue(plan(s, planConfig({ slots: ['bs-w1', 'bs-w2'] })), B)).toMatchObject([
      { rule: '3.1', kind: 'start_phase', slot: 'bs-w2' },
    ]);
  });

  test('two task issues of one repo start one per tick, not both', () => {
    const s = snapshot({
      issues: [taskIn(A, 'webapp', 'bs-w1'), taskIn(B, 'webapp', 'bs-w2')],
    });
    const actions = startsOf(plan(s, planConfig({ slots: ['bs-w1', 'bs-w2'] })));
    expect(actions).toMatchObject([{ issue: A }]);
  });

  test('task issues of different repos start in the same tick', () => {
    const s = snapshot({
      issues: [taskIn(A, 'webapp', 'bs-w1'), taskIn(B, 'api', 'bs-w2')],
    });
    const actions = startsOf(plan(s, planConfig({ slots: ['bs-w1', 'bs-w2'] })));
    expect(actions.map((a) => 'issue' in a && a.issue)).toEqual([A, B]);
  });

  const two = planConfig({ slots: ['bs-w1', 'bs-w2'] });
  const stale = (id: string, slot: string) => run(id, { phase: 'run', slot, started_at: STALE });

  test('a restart (2.8) waits while another issue of the repo has a session', () => {
    const a = taskIn(A, 'webapp', 'bs-w1', { status: 'running', phase: 'run' });
    const b = taskIn(B, 'webapp', 'bs-w2', { status: 'running' });
    const s = snapshot({
      issues: [a, b],
      runs: [stale(A, 'bs-w1'), run(B, { phase: 'run', slot: 'bs-w2' })],
      live: [`bs-${B}-run-1`],
    });
    expect(forIssue(plan(s, two), A)).toEqual([]);
  });

  test('a stale run does not block its own restart', () => {
    const a = taskIn(A, 'webapp', 'bs-w1', { status: 'running', phase: 'run' });
    const s = snapshot({ issues: [a], runs: [stale(A, 'bs-w1')], live: [] });
    expect(forIssue(plan(s, two), A)).toMatchObject([{ rule: '2.8', kind: 'restart' }]);
  });

  test('a restart waiting for its slot keeps the repo: 3.1 starts no other issue there', () => {
    const a = taskIn(A, 'webapp', 'bs-w1', { status: 'running', phase: 'run' });
    const b = taskIn(B, 'webapp', 'bs-w2');
    const filler = held(
      'bck-0000f',
      { workflow: 'direct', status: 'running' },
      { assignee: 'spw' },
    );
    const s = snapshot({
      issues: [a, b, filler],
      runs: [stale(A, 'bs-w1'), run('bck-0000f', { slot: 'bs-w1' })],
      live: ['bs-bck-0000f-build-1'],
    });
    const actions = plan(s, two);
    expect(forIssue(actions, A)).toEqual([]);
    expect(forIssue(actions, B)).toEqual([]);
  });

  test('a session in another mode does not occupy the clone', () => {
    const first = held(A, { workflow: 'direct', repo: 'webapp', status: 'running' });
    const second = taskIn(B, 'webapp', 'bs-w2');
    const r = run(A, { phase: 'build', slot: 'bs-w1' });
    const s = snapshot({ issues: [first, second], runs: [r] });
    expect(forIssue(plan(s, planConfig({ slots: ['bs-w1', 'bs-w2'] })), B)).toMatchObject([
      { kind: 'start_phase' },
    ]);
  });
});

describe('3.2 claim', () => {
  test('two free slots and one order → two claims', () => {
    expect(claims(plan(snapshot()))).toEqual([
      { rule: '3.2', kind: 'claim', slot: 'bs-w1', orders: [1], exclude: [] },
      { rule: '3.2', kind: 'claim', slot: 'bs-w2', orders: [1], exclude: [] },
    ]);
  });

  test('a slot restarting its failed issue claims nothing', () => {
    const i = held(A, { status: 'failed', phase: 'build', attempts: 1 });
    const actions = plan(snapshot({ issues: [i], runs: [run(A, { status: 'failed' })] }));
    expect(forIssue(actions, A)).toMatchObject([{ kind: 'start_phase', slot: 'bs-w1' }]);
    expect(claims(actions).map((c) => c.kind === 'claim' && c.slot)).toEqual(['bs-w2']);
  });

  test('a slot with a session, or holding an issue being booked, claims nothing', () => {
    const a = held(A, { status: 'running', phase: 'build' });
    const b = held(B, { status: 'running', phase: 'build' }, { assignee: 'bs-w2' });
    const actions = plan(snapshot({ issues: [a, b], runs: [run(A)] }));
    expect(kinds(forIssue(actions, B))).toEqual(['book_crash']);
    expect(claims(actions)).toEqual([]);
  });

  test('a slot whose issue is being resumed claims nothing', () => {
    const i = issue(A, { state: 'blocked', assignee: 'bs-w1', blocked_by: ['bck-0000x'] });
    const actions = plan(snapshot({ issues: [i], unblockable: [A] }));
    expect(claims(actions).map((c) => c.kind === 'claim' && c.slot)).toEqual(['bs-w2']);
  });

  test('a slot holding a self-resumed waiting in_progress issue without session claims nothing', () => {
    const i = issue(A, {
      state: 'in_progress',
      assignee: 'bs-w1',
      bs: { status: 'waiting', phase: 'build' },
    });
    const actions = plan(snapshot({ issues: [i], live: [] }));
    expect(claims(actions).map((c) => c.kind === 'claim' && c.slot)).toEqual(['bs-w2']);
  });

  test('a waiting issue on blocked frees its own slot: the slot claims new work', () => {
    const i = issue(A, {
      state: 'blocked',
      assignee: 'bs-w1',
      blocked_by: ['bck-0000x'],
      bs: { status: 'waiting', phase: 'build' },
    });
    const s = snapshot({
      issues: [i],
      blockers: [issue('bck-0000x', { state: 'todo', creator: 'backstube' })],
    });
    expect(claims(plan(s)).map((c) => c.kind === 'claim' && c.slot)).toContain('bs-w1');
  });

  test('the resumed slot is not claimed for new work in the same tick', () => {
    const i = issue(A, {
      state: 'blocked',
      assignee: 'bs-w1',
      blocked_by: ['bck-0000x'],
      bs: { status: 'waiting', phase: 'build' },
    });
    const actions = plan(snapshot({ issues: [i], unblockable: [A] }));
    expect(kinds(forIssue(actions, A))).toEqual(['resume']);
    expect(claims(actions).map((c) => c.kind === 'claim' && c.slot)).toEqual(['bs-w2']);
  });

  test('orders in ID order, active and stuck ones; skip and close are excluded', () => {
    const s = snapshot({
      issues: [
        issue(A, { bs: { skip: true } }),
        issue(B, { bs: { phase: 'close' } }),
        issue('bck-0000c', { bs: { phase: 'build' } }),
      ],
      orders: [order(3), order(2, 'stuck'), order(1)],
      orderIssues: { 1: [A, B, 'bck-0000c'], 2: [], 3: [] },
    });
    expect(claims(plan(s, planConfig({ slots: ['bs-w1'] })))).toEqual([
      { rule: '3.2', kind: 'claim', slot: 'bs-w1', orders: [1, 2, 3], exclude: [A, B] },
    ]);
  });

  test('no active or stuck order → no claim', () => {
    expect(
      claims(plan(snapshot({ orders: [order(1, 'stopped')], orderIssues: { 1: [] } }))),
    ).toEqual([]);
  });
});

describe('2.6 close (backstube.md §2.5.5, §2.9.3)', () => {
  const P = 'bck-0000p';
  const parent = (bs: Record<string, string | number | boolean> = {}, over: Partial<Issue> = {}) =>
    issue(P, { state: 'todo', bs: { phase: 'close', status: 'done', ...bs }, ...over });
  const part = (id: string, state: Issue['state']) => issue(id, { state, parent: P });
  const closing = (actions: Action[]) => forIssue(actions, P).filter((a) => a.rule === '2.6');

  test('a split parent with open parts gets nothing', () => {
    const s = snapshot({ issues: [parent(), part(A, 'done'), part(B, 'in_progress')] });
    expect(closing(plan(s))).toEqual([]);
  });

  test('an open part outside the order scope keeps the parent waiting, without a slot', () => {
    for (const p of [parent(), parent({ proposal: 'docs/proposals/x.md' })]) {
      const s = snapshot({ issues: [p, part(A, 'done')], parts: [part(B, 'todo')] });
      expect(s.issues.has(B)).toBe(false);
      expect(closing(plan(s))).toEqual([]);
    }
  });

  test('settled parts outside the order scope count like the ones inside', () => {
    const done = snapshot({ issues: [parent(), part(A, 'done')], parts: [part(B, 'done')] });
    expect(closing(plan(done))).toEqual([{ rule: '2.6', kind: 'close_issue', issue: P }]);
    const stopped = snapshot({
      issues: [parent(), part(A, 'done')],
      parts: [part(B, 'cancelled')],
    });
    expect(closing(plan(stopped))).toEqual([
      { rule: '2.6', kind: 'hold', issue: P, reason: closePartStoppedText(B, 'cancelled') },
    ]);
  });

  test('a parent without any part gets nothing', () => {
    expect(closing(plan(snapshot({ issues: [parent()] })))).toEqual([]);
  });

  test('a parent that is not on phase close, not todo or with an assignee or skip gets nothing', () => {
    const parts = [part(A, 'done')];
    for (const p of [
      parent({ phase: 'merge' }),
      parent({}, { state: 'in_progress', assignee: 'bs-w1' }),
      parent({}, { assignee: 'spw' }),
      parent({ skip: true }),
    ]) {
      expect(closing(plan(snapshot({ issues: [p, ...parts] })))).toEqual([]);
    }
  });

  test('all parts done without proposal: close_issue', () => {
    const s = snapshot({ issues: [parent(), part(A, 'done'), part(B, 'done')] });
    expect(closing(plan(s))).toEqual([{ rule: '2.6', kind: 'close_issue', issue: P }]);
  });

  test('a close_issue claim of the Backstube itself is resumed after a crash', () => {
    const p = parent({}, { state: 'in_progress', assignee: 'backstube' });
    const s = snapshot({ issues: [p, part(A, 'done')] });
    expect(closing(plan(s))).toMatchObject([{ kind: 'close_issue' }]);
  });

  test('an own claim of the Backstube with an open part plans close_issue to release it', () => {
    const own = parent({}, { state: 'in_progress', assignee: 'backstube' });
    const inside = snapshot({ issues: [own, part(A, 'done'), part(B, 'todo')] });
    expect(closing(plan(inside))).toEqual([{ rule: '2.6', kind: 'close_issue', issue: P }]);
    const outside = snapshot({ issues: [own, part(A, 'done')], parts: [part(B, 'todo')] });
    expect(closing(plan(outside))).toEqual([{ rule: '2.6', kind: 'close_issue', issue: P }]);
    const waiting = snapshot({ issues: [parent(), part(A, 'done')], parts: [part(B, 'todo')] });
    expect(closing(plan(waiting))).toEqual([]);
  });

  test('settled parts count: done, cancelled and rejected all end the wait', () => {
    const s = snapshot({ issues: [parent(), part(A, 'done'), part(B, 'cancelled')] });
    expect(closing(plan(s))).toMatchObject([{ kind: 'hold' }]);
  });

  test('all parts done with proposal: claim_close in a free slot', () => {
    const p = parent({ proposal: 'docs/proposals/x.md' });
    const s = snapshot({ issues: [p, part(A, 'done')], live: [] });
    const actions = closing(plan(s));
    expect(actions).toMatchObject([
      {
        rule: '2.6',
        kind: 'claim_close',
        issue: P,
        slot: 'bs-w1',
        plan: { phase: { name: 'close' } },
      },
    ]);
  });

  test('claim_close takes the first slot that is neither busy nor holding an issue', () => {
    const p = parent({ proposal: 'docs/proposals/x.md' });
    const w1 = held(B, { status: 'running', phase: 'build' });
    const s = snapshot({ issues: [p, part(A, 'done'), w1], runs: [run(B)] });
    expect(closing(plan(s))).toMatchObject([{ kind: 'claim_close', slot: 'bs-w2' }]);
    const gap = held(B, { status: 'done', phase: 'build' });
    expect(closing(plan(snapshot({ issues: [p, part(A, 'done'), gap] })))).toMatchObject([
      { kind: 'claim_close', slot: 'bs-w2' },
    ]);
  });

  test('no free slot: nothing', () => {
    const p = parent({ proposal: 'docs/proposals/x.md' });
    const s = snapshot({ issues: [p, part(A, 'done')] });
    expect(closing(plan(s, planConfig({ slots: ['bs-w1'] })))).toMatchObject([
      { kind: 'claim_close' },
    ]);
    const busy = held(B, { status: 'running', phase: 'build' });
    const one = snapshot({ issues: [p, part(A, 'done'), busy], runs: [run(B)] });
    expect(closing(plan(one, planConfig({ slots: ['bs-w1'] })))).toEqual([]);
  });

  test('two parents with proposal take two different slots', () => {
    const q = issue('bck-0000q', {
      state: 'todo',
      bs: { phase: 'close', status: 'done', proposal: 'docs/proposals/y.md' },
    });
    const s = snapshot({
      issues: [
        parent({ proposal: 'docs/proposals/x.md' }),
        q,
        part(A, 'done'),
        issue(B, { state: 'done', parent: 'bck-0000q' }),
      ],
    });
    const slots = plan(s).flatMap((a) => (a.kind === 'claim_close' ? [a.slot] : []));
    expect(slots).toEqual(['bs-w1', 'bs-w2']);
  });

  test('a cancelled part holds the parent once', () => {
    const stopped = part(A, 'rejected');
    const first = closing(plan(snapshot({ issues: [parent(), stopped, part(B, 'done')] })));
    expect(first).toEqual([
      { rule: '2.6', kind: 'hold', issue: P, reason: closePartStoppedText(A, 'rejected') },
    ]);
    const held = parent({}, { state: 'on_hold' });
    expect(closing(plan(snapshot({ issues: [held, stopped, part(B, 'done')] })))).toEqual([]);
  });

  test('an unknown workflow holds a parent with proposal instead of claiming', () => {
    const p = parent({ proposal: 'docs/proposals/x.md', workflow: 'nope' });
    expect(closing(plan(snapshot({ issues: [p, part(A, 'done')] })))).toMatchObject([
      { kind: 'hold' },
    ]);
  });

  test('a workflow without merge resets the phase', () => {
    const p = parent({ proposal: 'docs/proposals/x.md', workflow: 'task' });
    expect(closing(plan(snapshot({ issues: [p, part(A, 'done')] })))).toMatchObject([
      { kind: 'reset_phase', from: 'close' },
    ]);
  });

  test('paused dispatch: nothing', () => {
    const s = snapshot({ issues: [parent(), part(A, 'done')], paused: { all: true, repos: [] } });
    expect(closing(plan(s))).toEqual([]);
    const repo = snapshot({
      issues: [parent({ proposal: 'docs/proposals/x.md' }, { repos: ['webapp'] }), part(A, 'done')],
      paused: { all: false, repos: ['webapp'] },
    });
    expect(closing(plan(repo))).toEqual([]);
  });

  test('the close comes after unblocked and before timeout in the rule order', () => {
    const s = snapshot({ issues: [parent(), part(A, 'done')] });
    expect(planTick(s, planCtx()).find((a) => a.kind === 'close_issue')).toMatchObject({
      expect: { state: 'todo', status: 'done', attempts: 0, round: 0 },
    });
  });
});

describe('pause (backstube.md §2.6.5)', () => {
  const C = 'bck-0000c';
  const D = 'bck-0000d';
  const E = 'bck-0000e';
  const K = 'bck-0000k';
  const cfg = planConfig({
    slots: ['bs-w1', 'bs-w2', 'bs-w3', 'bs-w4', 'bs-w5'],
    workflows: { notes: { repo: 'none', cwd: 'scratch', phases: [{ name: 'write' }] } },
  });
  /**
   * A und C liegen in `webapp` (per `backstube.repo`, auch mit Ref), B in `api` (erster Eintrag in
   * `repos`). D nennt `webapp`, sein Workflow hat aber kein Repo; E hat keins. K hat der Mensch
   * angehalten: Seine Review-Session endet nach Regel 2.1, gleich ob pausiert.
   */
  const issues = [
    held(A, { repo: 'webapp' }),
    held(
      B,
      { status: 'done', phase: 'merge' },
      { state: 'review', assignee: 'bs-w2', repos: ['api'] },
    ),
    issue(C, { bs: { repo: 'webapp@main' } }),
    held(D, { workflow: 'notes', repo: 'webapp' }, { assignee: 'bs-w3' }),
    held(E, { workflow: 'task' }, { assignee: 'bs-w4' }),
    issue(K, { state: 'on_hold', assignee: 'spw', bs: { status: 'running', phase: 'review' } }),
  ];
  const runs = [run(K, { phase: 'review', slot: 'bs-review' })];
  const rows = (paused: { all?: boolean; repos?: readonly string[] }) =>
    plan(snapshot({ issues, runs, paused }), cfg).map((a) => [
      a.rule,
      a.kind,
      'issue' in a ? a.issue : a.kind === 'claim' ? `${a.slot} -${a.exclude.join(',')}` : '',
    ]);

  const kill = ['2.1', 'kill', K];
  const startA = ['3.1', 'start_phase', A];
  const mergeB = ['3.1', 'enqueue_merge', B];
  const startD = ['3.1', 'start_phase', D];
  const startE = ['3.1', 'start_phase', E];
  const all = [kill, startA, mergeB, startD, startE];

  test.each([
    [
      'not paused, as after resume',
      {},
      [...all, ['3.2', 'claim', 'bs-w2 -'], ['3.2', 'claim', 'bs-w5 -']],
    ],
    ['all paused: reconcile only', { all: true }, [kill]],
    ['all paused, repos too', { all: true, repos: ['webapp'] }, [kill]],
    [
      'webapp paused: no dispatch for A and C, the issue without repo goes on',
      { repos: ['webapp'] },
      [
        kill,
        mergeB,
        startD,
        startE,
        ['3.2', 'claim', `bs-w2 -${A},${C}`],
        ['3.2', 'claim', `bs-w5 -${A},${C}`],
      ],
    ],
    [
      'api paused: no merge for B',
      { repos: ['api'] },
      [
        kill,
        startA,
        startD,
        startE,
        ['3.2', 'claim', `bs-w2 -${B}`],
        ['3.2', 'claim', `bs-w5 -${B}`],
      ],
    ],
    [
      'a repo no issue uses',
      { repos: ['elsewhere'] },
      [...all, ['3.2', 'claim', 'bs-w2 -'], ['3.2', 'claim', 'bs-w5 -']],
    ],
  ] as const)('%s', (_, paused, expected) => {
    expect(rows(paused)).toEqual(expected);
  });

  test('reconcile goes on under a global pause, except the restart of 2.8', () => {
    const s = (paused: { all?: boolean }) =>
      snapshot({
        issues: [
          held(A, { status: 'done', phase: 'build' }),
          held(B, { status: 'running', phase: 'build' }, { assignee: 'bs-w2' }),
          held(C, { status: 'failed', phase: 'build', attempts: 2 }, { assignee: 'bs-w3' }),
        ],
        runs: [run(A), run(B, { slot: 'bs-w2', started_at: STALE })],
        live: [run(A).id],
        paused,
      });
    const reconcile = planTick(s({}), planCtx(cfg)).filter((a) => !a.rule.startsWith('3.'));
    expect(reconcile.map((a) => [a.rule, a.kind])).toEqual([
      ['2.2', 'kill'],
      ['2.8', 'restart'],
      ['2.4', 'escalate'],
    ]);
    expect(planTick(s({ all: true }), planCtx(cfg))).toEqual(
      reconcile.filter((a) => a.rule !== '2.8'),
    );
  });

  describe('a restart is new work: 2.8 waits, and 2.3 books no crash', () => {
    const stale = (id: string, slot: string, phase = 'build') =>
      run(id, { phase, slot, started_at: STALE });
    const s = (paused: { all?: boolean; repos?: readonly string[] }) =>
      snapshot({
        issues: [
          held(A, { status: 'running', phase: 'build', repo: 'webapp' }),
          held(B, { status: 'running', phase: 'build', repo: 'api' }, { assignee: 'bs-w2' }),
          held(
            C,
            { status: 'running', phase: 'merge', repo: 'webapp' },
            {
              assignee: 'bs-w3',
              state: 'review',
            },
          ),
        ],
        runs: [
          stale(A, 'bs-w1'),
          run(B, { slot: 'bs-w2', handle: null }),
          stale(C, 'bs-w3', 'merge'),
        ],
        live: [],
        paused,
      });
    const rows = (paused: { all?: boolean; repos?: readonly string[] }) =>
      plan(s(paused), cfg).map((a) => [a.rule, a.kind, 'issue' in a ? a.issue : '']);

    test.each([
      [
        'not paused, as after resume',
        {},
        [
          ['2.8', 'restart', A],
          ['2.8', 'restart', B],
          ['2.8', 'enqueue_merge', C],
        ],
      ],
      ['all paused: nothing at all', { all: true }, []],
      ['webapp paused: only B restarts', { repos: ['webapp'] }, [['2.8', 'restart', B]]],
    ] as const)('%s', (_, paused, expected) => {
      const actions = rows(paused).filter(([rule]) => rule !== '3.2');
      expect(actions).toEqual(expected);
    });
  });
});

test('every action carries its rule and planning is deterministic', () => {
  const s = snapshot({
    issues: [
      held(A, { status: 'running', phase: 'build', attempts: 1 }),
      held(B, {}, { assignee: 'bs-w2' }),
    ],
    mergeJobs: [mergeJob(1, A, 'running')],
  });
  const first = plan(s);
  expect(first.every((a) => typeof a.rule === 'string')).toBe(true);
  expect(plan(s)).toEqual(first);
});

describe('counters ignore runs that never started', () => {
  const T1 = '2026-06-01T11:00:00.000Z';
  const T2 = '2026-06-01T11:10:00.000Z';
  const T3 = '2026-06-01T11:20:00.000Z';

  test('an orphan run of the next phase does not suppress resetAttempts', () => {
    const i = held(A, { status: 'done', phase: 'review', attempts: 1 }, { state: 'review' });
    const runs = [
      run(A, { id: 'r1', phase: 'build', status: 'done', started_at: T1 }),
      run(A, { id: 'r2', phase: 'review', status: 'done', handle: null, started_at: T2 }),
    ];
    expect(forIssue(plan(snapshot({ issues: [i], runs, live: [] })), A)).toMatchObject([
      {
        rule: '3.1',
        kind: 'start_phase',
        plan: { phase: { name: 'review' } },
        resetAttempts: true,
      },
    ]);
  });

  test('an orphan run after the review does not suppress bumpRound', () => {
    const i = held(A, { status: 'done', phase: 'build', round: 0 });
    const runs = [
      run(A, { id: 'r1', phase: 'build', status: 'done', started_at: T1 }),
      run(A, { id: 'r2', phase: 'review', slot: 'bs-review', status: 'done', started_at: T2 }),
      run(A, { id: 'r3', phase: 'build', status: 'done', handle: null, started_at: T3 }),
    ];
    expect(forIssue(plan(snapshot({ issues: [i], runs, live: [] })), A)).toMatchObject([
      { rule: '3.1', kind: 'start_phase', plan: { phase: { name: 'build' } }, bumpRound: true },
    ]);
  });

  test('a run without handle that is the session still counts', () => {
    const i = held(
      A,
      { status: 'done', phase: 'review', attempts: 1, session: 'r2' },
      { state: 'review' },
    );
    const runs = [
      run(A, { id: 'r1', phase: 'build', status: 'done', started_at: T1 }),
      run(A, { id: 'r2', phase: 'review', status: 'done', handle: null, started_at: T2 }),
    ];
    expect(forIssue(plan(snapshot({ issues: [i], runs, live: [] })), A)).toMatchObject([
      { kind: 'start_phase', resetAttempts: false },
    ]);
  });
});

describe('3.3 merge queues', () => {
  const C = 'bck-0000c';
  const D = 'bck-00d01';
  const E = 'bck-0000e';
  /** Ein Issue in Phase `merge`, gehalten von `bs-w1`, im Repo `repo`. */
  const merging = (
    id: string,
    repo: string,
    bs: Record<string, string | boolean> = {},
    over: Partial<Issue> = {},
  ) => held(id, { phase: 'merge', repo, ...bs }, { state: 'review', ...over });
  const job = (id: number, of: string, repo: string, status: MergeJobRow['status'] = 'pending') =>
    mergeJob(id, of, status, { repo });
  const revertJob = (id: number, of: string, repo: string): MergeJobRow => ({
    ...job(id, of, repo),
    kind: 'revert',
    branch: 'a'.repeat(40),
  });
  const QUEUE_KINDS: readonly Action['kind'][] = ['start_job', 'abort_job'];
  const queueActions = (actions: Action[]) => actions.filter((a) => QUEUE_KINDS.includes(a.kind));
  const cfgWith = (verify_concurrency: number) => planConfig({ limits: { verify_concurrency } });

  type Case = {
    issues: Issue[];
    jobs: MergeJobRow[];
    active?: number[];
    paused?: { all?: boolean; repos?: string[] };
    concurrency?: number;
    expected: Action[];
  };

  test.each<[string, Case]>([
    [
      'two queues, verify_concurrency 1: one start_job, the older queue first',
      {
        issues: [merging(A, 'webapp'), merging(B, 'api')],
        jobs: [job(1, A, 'webapp'), job(2, B, 'api')],
        expected: [{ rule: '3.3', kind: 'start_job', job: 1, issue: A }],
      },
    ],
    [
      'two queues, verify_concurrency 2: both start',
      {
        issues: [merging(A, 'webapp'), merging(B, 'api')],
        jobs: [job(1, A, 'webapp'), job(2, B, 'api')],
        concurrency: 2,
        expected: [
          { rule: '3.3', kind: 'start_job', job: 1, issue: A },
          { rule: '3.3', kind: 'start_job', job: 2, issue: B },
        ],
      },
    ],
    [
      'a running job in queue A: nothing in A, nothing in B (semaphore)',
      {
        issues: [merging(A, 'webapp'), merging(C, 'webapp'), merging(B, 'api')],
        jobs: [job(1, A, 'webapp', 'running'), job(2, C, 'webapp'), job(3, B, 'api')],
        active: [1],
        expected: [],
      },
    ],
    [
      'a running job in queue A with verify_concurrency 2: B starts, A waits',
      {
        issues: [merging(A, 'webapp'), merging(C, 'webapp'), merging(B, 'api')],
        jobs: [job(1, A, 'webapp', 'running'), job(2, C, 'webapp'), job(3, B, 'api')],
        active: [1],
        concurrency: 2,
        expected: [{ rule: '3.3', kind: 'start_job', job: 3, issue: B }],
      },
    ],
    [
      'a job that is still settling (active, no longer running) occupies its queue',
      {
        issues: [merging(A, 'webapp'), merging(C, 'webapp')],
        jobs: [job(1, A, 'webapp', 'merged'), job(2, C, 'webapp')],
        active: [1],
        concurrency: 2,
        expected: [],
      },
    ],
    [
      'pause for repo webapp only: api starts',
      {
        issues: [merging(A, 'webapp'), merging(B, 'api')],
        jobs: [job(1, A, 'webapp'), job(2, B, 'api')],
        paused: { repos: ['webapp'] },
        expected: [{ rule: '3.3', kind: 'start_job', job: 2, issue: B }],
      },
    ],
    [
      'global pause: nothing',
      {
        issues: [merging(A, 'webapp'), merging(B, 'api')],
        jobs: [job(1, A, 'webapp'), job(2, B, 'api')],
        paused: { all: true },
        expected: [],
      },
    ],
    [
      'an issue on its merge phase starts its job without a decision, even with backstube.merge manual from an existing backlog (backstube.md §3.30)',
      {
        issues: [merging(A, 'webapp', { merge: 'manual' })],
        jobs: [job(1, A, 'webapp')],
        expected: [{ rule: '3.3', kind: 'start_job', job: 1, issue: A }],
      },
    ],
    ...(['blocked', 'on_hold', 'cancelled', 'rejected'] as const).map((state): [string, Case] => [
      `a pending job of an issue on ${state} is skipped and does not block the queue`,
      {
        issues: [merging(A, 'webapp', {}, { state }), merging(B, 'webapp')],
        jobs: [job(1, A, 'webapp'), job(2, B, 'webapp')],
        expected: [{ rule: '3.3', kind: 'start_job', job: 2, issue: B }],
      },
    ]),
    [
      'a pending job of an issue with backstube.skip or gone from the snapshot is skipped',
      {
        issues: [merging(A, 'webapp', { skip: true }), merging(B, 'webapp')],
        jobs: [job(1, A, 'webapp'), job(2, C, 'webapp'), job(3, B, 'webapp')],
        expected: [{ rule: '3.3', kind: 'start_job', job: 3, issue: B }],
      },
    ],
    [
      'a revert job of a done issue starts (backstube.md §2.6.5)',
      {
        issues: [merging(A, 'webapp', {}, { state: 'done' })],
        jobs: [revertJob(1, A, 'webapp')],
        expected: [{ rule: '3.3', kind: 'start_job', job: 1, issue: A }],
      },
    ],
    [
      'a revert job of an issue its own reopen batch put on hold starts (recovery after a crash)',
      {
        issues: [merging(A, 'webapp', {}, { state: 'on_hold' })],
        jobs: [revertJob(1, A, 'webapp')],
        expected: [{ rule: '3.3', kind: 'start_job', job: 1, issue: A }],
      },
    ],
    ...(['cancelled', 'rejected'] as const).map((state): [string, Case] => [
      `a revert job of an issue on ${state} is skipped`,
      {
        issues: [merging(A, 'webapp', {}, { state }), merging(B, 'webapp')],
        jobs: [revertJob(1, A, 'webapp'), job(2, B, 'webapp')],
        expected: [{ rule: '3.3', kind: 'start_job', job: 2, issue: B }],
      },
    ]),
    [
      'a revert job with backstube.skip or gone is skipped',
      {
        issues: [merging(A, 'webapp', { skip: true }, { state: 'done' }), merging(B, 'webapp')],
        jobs: [revertJob(1, A, 'webapp'), revertJob(2, C, 'webapp'), job(3, B, 'webapp')],
        expected: [{ rule: '3.3', kind: 'start_job', job: 3, issue: B }],
      },
    ],
    [
      'a running revert job of a done or reopened (on_hold) issue is not aborted',
      {
        issues: [
          merging(A, 'webapp', {}, { state: 'done' }),
          merging(B, 'api', {}, { state: 'on_hold' }),
        ],
        jobs: [
          { ...revertJob(1, A, 'webapp'), status: 'running' },
          { ...revertJob(2, B, 'api'), status: 'running' },
        ],
        active: [1, 2],
        concurrency: 2,
        expected: [],
      },
    ],
    [
      'a running revert job of a cancelled, reopened (backlog, in_progress), skipped or gone issue: abort_job',
      {
        issues: [
          merging(A, 'webapp', {}, { state: 'cancelled' }),
          merging(B, 'api', { skip: true }, { state: 'done' }),
          merging(D, 'docs', {}, { state: 'backlog' }),
          merging(E, 'web', {}, { state: 'in_progress' }),
        ],
        jobs: [
          { ...revertJob(1, A, 'webapp'), status: 'running' },
          { ...revertJob(2, B, 'api'), status: 'running' },
          { ...revertJob(3, C, 'lib'), status: 'running' },
          { ...revertJob(4, D, 'docs'), status: 'running' },
          { ...revertJob(5, E, 'web'), status: 'running' },
        ],
        active: [1, 2, 3, 4, 5],
        concurrency: 5,
        expected: [
          { rule: '2.1', kind: 'abort_job', job: 1, issue: A },
          { rule: '2.1', kind: 'abort_job', job: 2, issue: B },
          { rule: '2.1', kind: 'abort_job', job: 3, issue: C },
          { rule: '2.1', kind: 'abort_job', job: 4, issue: D },
          { rule: '2.1', kind: 'abort_job', job: 5, issue: E },
        ],
      },
    ],
    [
      'on_hold with a running job: abort_job by 2.1, the queue stays occupied',
      {
        issues: [merging(A, 'webapp', {}, { state: 'on_hold' }), merging(B, 'webapp')],
        jobs: [job(1, A, 'webapp', 'running'), job(2, B, 'webapp')],
        active: [1],
        concurrency: 2,
        expected: [{ rule: '2.1', kind: 'abort_job', job: 1, issue: A }],
      },
    ],
    [
      'cancelled, rejected, skip and gone with a running job: abort_job',
      {
        issues: [
          merging(A, 'webapp', {}, { state: 'cancelled' }),
          merging(B, 'api', {}, { state: 'rejected' }),
          merging(C, 'lib', { skip: true }),
        ],
        jobs: [
          job(1, A, 'webapp', 'running'),
          job(2, B, 'api', 'running'),
          job(3, C, 'lib', 'running'),
          job(4, D, 'docs', 'running'),
        ],
        active: [1, 2, 3, 4],
        concurrency: 4,
        expected: [
          { rule: '2.1', kind: 'abort_job', job: 1, issue: A },
          { rule: '2.1', kind: 'abort_job', job: 2, issue: B },
          { rule: '2.1', kind: 'abort_job', job: 3, issue: C },
          { rule: '2.1', kind: 'abort_job', job: 4, issue: D },
        ],
      },
    ],
    [
      'a running job without a live strand is requeued by 2.9 and occupies its queue this tick',
      {
        issues: [merging(A, 'webapp'), merging(B, 'webapp')],
        jobs: [job(1, A, 'webapp', 'running'), job(2, B, 'webapp')],
        concurrency: 2,
        expected: [],
      },
    ],
  ])('%s', (_name, c) => {
    const s = snapshot({
      issues: c.issues,
      mergeJobs: c.jobs,
      activeJobs: c.active ?? [],
      paused: c.paused ?? {},
    });
    expect(queueActions(plan(s, cfgWith(c.concurrency ?? 1)))).toEqual(c.expected);
  });

  test('an issue another rule already acts on waits; the queue does not skip it', () => {
    // Regel 2.1 beendet die Session von A; sein Job ist der Kopf der Queue und wartet.
    const a = merging(A, 'webapp', { status: 'running' }, { assignee: 'spw' });
    const s = snapshot({
      issues: [a, merging(B, 'webapp')],
      runs: [run(A, { phase: 'merge' })],
      mergeJobs: [job(1, A, 'webapp'), job(2, B, 'webapp')],
    });
    expect(queueActions(plan(s, cfgWith(2)))).toEqual([]);
  });
});

describe('3.1 merge phase after a job ended', () => {
  const i = held(A, { status: 'done', phase: 'merge' }, { state: 'review' });
  test.each([
    [
      'conflict of the youngest job without feedback: integrate, no new job',
      'conflict',
      [failure(1, A, 1)],
      ['start_integrate'],
    ],
    [
      'verify_failed of the youngest job without feedback: integrate, no new job',
      'verify_failed',
      [failure(1, A, 1, { kind: 'verify_failed' })],
      ['start_integrate'],
    ],
    [
      'feedback already set (integrate ran): a new job',
      'conflict',
      [failure(1, A, 1, { feedback: 'integrate-1.json' })],
      ['enqueue_merge'],
    ],
    [
      'a failure of an older job only: a new job',
      'conflict',
      [failure(1, A, 0)],
      ['enqueue_merge'],
    ],
  ] as const)('%s', (_name, status, failures, expected) => {
    const s = snapshot({
      issues: [i],
      mergeJobs: [mergeJob(0, A, 'conflict'), mergeJob(1, A, status)],
      failures: [...failures],
    });
    expect(kinds(forIssue(plan(s), A))).toEqual(expected);
  });

  test('a job that has settled in the database but is still active counts as open', () => {
    const s = snapshot({ issues: [i], mergeJobs: [mergeJob(1, A, 'merged')], activeJobs: [1] });
    expect(forIssue(plan(s), A)).toEqual([]);
  });
});

describe('3.1 a fresh-base conflict without job (backstube.md §2.6.1)', () => {
  test('on phase integrate the row without job starts the round', () => {
    const s = snapshot({
      issues: [held(A, { phase: 'integrate' })],
      failures: [failure(1, A, null)],
    });
    expect(forIssue(plan(s), A)).toMatchObject([
      { rule: '3.1', kind: 'start_integrate', slot: 'bs-w1', failure: 1 },
    ]);
  });

  test('a repeated fingerprint of a row without job escalates', () => {
    const s = snapshot({
      issues: [held(A, { phase: 'integrate', round: 1 })],
      failures: [
        failure(1, A, null, { fingerprint: 'X', feedback: 'integrate-1.json' }),
        failure(2, A, null, { round: 2, fingerprint: 'X' }),
      ],
    });
    expect(forIssue(plan(s), A)).toMatchObject([
      { rule: '2.4', kind: 'escalate', reason: 'repeated' },
    ]);
  });

  test('on another phase the row without job is not pending: the merge phase enqueues', () => {
    const i = held(A, { status: 'done', phase: 'merge' }, { state: 'review' });
    const s = snapshot({ issues: [i], failures: [failure(1, A, null)] });
    expect(kinds(forIssue(plan(s), A))).toEqual(['enqueue_merge']);
  });

  test('a later merge job overtakes the row without job', () => {
    const i = held(A, { status: 'failed', phase: 'integrate', attempts: 1, round: 2 });
    const s = snapshot({
      issues: [i],
      runs: [run(A, { phase: 'integrate', status: 'failed' })],
      mergeJobs: [mergeJob(1, A, 'conflict', { created_at: RECENT })],
      failures: [
        failure(1, A, null, { created_at: STALE }),
        failure(2, A, 1, { round: 2, feedback: 'integrate-2.json' }),
      ],
    });
    expect(forIssue(plan(s), A)).toMatchObject([
      { rule: '3.1', kind: 'start_phase', plan: { phase: { name: 'integrate' } } },
    ]);
  });
});

describe('2.4 and 3.1 circuit breaker (backstube.md §2.7.4)', () => {
  /** Issue nach einem gescheiterten Job: Phase `merge`, `done`, State `review`. */
  const failed = (round: number) =>
    held(A, { status: 'done', phase: 'merge', round }, { state: 'review' });

  /**
   * Frühere Runden `history` (je mit `feedback`, Job `n`), dann die anstehende Zeile `next` des
   * jüngsten Jobs mit `round = backstube.round + 1`.
   */
  function breaker(history: string[], next: string, round: number, escalated = false) {
    const rows = history.map((fp, n) =>
      failure(n + 1, A, n + 1, {
        round: n + 1,
        fingerprint: fp,
        feedback: `integrate-${n + 1}.json`,
      }),
    );
    const job = history.length + 1;
    const pending = failure(job, A, job, { round: round + 1, fingerprint: next });
    return snapshot({
      issues: [failed(round)],
      mergeJobs: rows
        .map((_, n) => mergeJob(n + 1, A, 'conflict'))
        .concat(mergeJob(job, A, 'conflict')),
      failures: [...rows, pending],
      ...(escalated ? { escalatedFailures: [job] } : {}),
    });
  }

  const integrate = (failureId: number): Partial<Action> => ({
    rule: '3.1',
    kind: 'start_integrate',
    issue: A,
    slot: 'bs-w1',
    failure: failureId,
  });
  const escalate = (reason: string, count: number, fingerprint: string): Partial<Action> =>
    ({
      rule: '2.4',
      kind: 'escalate',
      issue: A,
      reason,
      count,
      fingerprint,
    }) as Partial<Action>;

  test.each([
    ['round 1, conflict A → integrate', [], 'A', 0, [integrate(1)]],
    ['history [A] + A → repeated', ['A'], 'A', 1, [escalate('repeated', 2, 'A')]],
    ['history [A, B] + A → oscillation', ['A', 'B'], 'A', 2, [escalate('oscillation', 3, 'A')]],
    ['history [A, B] + B → repeated', ['A', 'B'], 'B', 2, [escalate('repeated', 3, 'B')]],
    ['round 2 of 3 + new C → integrate', ['A', 'B'], 'C', 2, [integrate(3)]],
    [
      'round 3 with integrate_rounds 3 + new C → integrate_rounds',
      ['A', 'B', 'D'],
      'C',
      3,
      [escalate('integrate_rounds', 4, 'C')],
    ],
  ] as const)('%s', (_name, history, next, round, expected) => {
    expect(forIssue(plan(breaker([...history], next, round)), A)).toMatchObject(expected);
  });

  test('the integrate round carries the plan of phase integrate in the slot of the assignee', () => {
    const [a] = forIssue(plan(breaker([], 'A', 0)), A);
    expect(a).toMatchObject({
      kind: 'start_integrate',
      plan: { workflow: 'direct', phase: { name: 'integrate', role: 'slot' }, harness: 'fake' },
    });
  });

  test('an escalated row is not escalated again; after the answer integrate starts for it', () => {
    expect(forIssue(plan(breaker(['A'], 'A', 0, true)), A)).toMatchObject([integrate(2)]);
    expect(forIssue(plan(breaker(['A', 'B', 'D'], 'C', 0, true)), A)).toMatchObject([integrate(4)]);
  });

  test('a later new failure is still compared against the full history', () => {
    // Runde 2 war eskaliert (Wiederholung von A), der Mensch hat fortgesetzt, `round` steht auf 1.
    const s = breaker(['A', 'A'], 'A', 1);
    expect(forIssue(plan(s), A)).toMatchObject([escalate('repeated', 2, 'A')]);
  });

  test('integrate waits for a busy slot and for the pause', () => {
    const busy = breaker([], 'A', 0);
    const other = held(B, { status: 'running', phase: 'build' });
    const withSession = {
      ...busy,
      issues: new Map([...busy.issues, [B, other]]),
      runs: [run(B)],
      live: new Set([run(B).id]),
    };
    expect(forIssue(plan(withSession), A)).toEqual([]);
    expect(forIssue(plan({ ...busy, paused: { all: true, repos: [] } }), A)).toEqual([]);
  });

  test('an unknown harness holds the issue instead of the integrate round', () => {
    const s = breaker([], 'A', 0);
    const ghost = held(
      A,
      { status: 'done', phase: 'merge', harness: 'ghost' },
      { state: 'review' },
    );
    const actions = forIssue(plan({ ...s, issues: new Map([[A, ghost]]) }), A);
    expect(actions).toMatchObject([{ rule: '3.1', kind: 'hold' }]);
  });

  test('a failed integrate session with budget left restarts phase integrate', () => {
    const i = held(A, { status: 'failed', phase: 'integrate', attempts: 1, round: 1 });
    const s = snapshot({
      issues: [i],
      runs: [run(A, { phase: 'integrate', status: 'failed' })],
      mergeJobs: [mergeJob(1, A, 'conflict')],
      failures: [failure(1, A, 1, { feedback: 'integrate-1.json' })],
    });
    expect(forIssue(plan(s), A)).toMatchObject([
      {
        rule: '3.1',
        kind: 'start_phase',
        plan: { phase: { name: 'integrate' } },
        resetAttempts: false,
      },
    ]);
  });

  test.each([
    ['repeated', ['A'], 'A', 1],
    ['integrate_rounds', ['A', 'B', 'D'], 'C', 3],
  ] as const)(
    '2.5 after an answered escalation for %s resets the round',
    (_r, history, next, round) => {
      const s = breaker([...history], next, round, true);
      const blocked = issue(A, {
        state: 'blocked',
        assignee: 'bs-w1',
        blocked_by: ['bck-0000x'],
        bs: { status: 'done', phase: 'merge', round },
      });
      const answered = {
        ...s,
        issues: new Map([[A, blocked]]),
        unblockable: new Set([A]),
        blockers: new Map([
          ['bck-0000x', issue('bck-0000x', { state: 'done', creator: 'backstube' })],
        ]),
      };
      expect(forIssue(plan(answered), A)).toEqual([
        {
          rule: '2.5',
          kind: 'resume',
          issue: A,
          resetAttempts: true,
          resetRound: true,
          clearWaiting: false,
        },
      ]);
    },
  );
});

describe('2.11 end of an order (backstube.md §2.3.3)', () => {
  const ends = (actions: Action[]) =>
    actions.filter((a) => ['finish_order', 'order_stuck', 'order_active'].includes(a.kind));
  const held1 = issue(A, { state: 'on_hold', title: 'Fix it' });
  const hanging = [
    { issue: A, title: 'Fix it', kind: 'on_hold', reason: 'On hold', on: [] },
  ] as const;

  test('a finished order is closed', () => {
    const s = snapshot({ issues: [issue(A, { state: 'done' }), issue(B, { state: 'cancelled' })] });
    expect(ends(plan(s))).toEqual([
      { rule: '2.11', kind: 'finish_order', order: 1, scope: [A, B] },
    ]);
  });

  test('a stuck order is announced once its set is new', () => {
    expect(ends(plan(snapshot({ issues: [held1] })))).toEqual([
      {
        rule: '2.11',
        kind: 'order_stuck',
        order: 1,
        hanging: [...hanging],
        seen: hangingIds([...hanging]),
        notify: true,
      },
    ]);
  });

  test('an issue that hangs at the allowlist leaves the order stuck, naming the requests', () => {
    const i = held(A, { status: 'failed', phase: 'build' }, { title: 'Fix it' });
    const r = run(A, { status: 'failed', ended_at: RECENT });
    const s = snapshot({ issues: [i], runs: [r], live: [], denials: { [r.id]: ['npm test'] } });
    const narrow = planConfig({
      harnesses: { fake: { runtime: 'acp', command: ['fake'], allow: ['read'] } },
    });
    expect(ends(plan(s, narrow))).toMatchObject([
      {
        kind: 'order_stuck',
        hanging: [
          {
            issue: A,
            title: 'Fix it',
            kind: 'allowlist',
            reason: 'Rejected by the allowlist: npm test',
            on: ['npm test'],
          },
        ],
      },
    ]);
  });

  test('a stuck order with the announced set gets nothing', () => {
    const s = snapshot({
      issues: [held1],
      orders: [order(1, 'stuck')],
      stuckSeen: { 1: hangingIds([...hanging]) },
    });
    expect(ends(plan(s))).toEqual([]);
  });

  test('an active order with the announced set goes to stuck without a notice', () => {
    const s = snapshot({ issues: [held1], stuckSeen: { 1: hangingIds([...hanging]) } });
    expect(ends(plan(s))).toMatchObject([{ kind: 'order_stuck', notify: false }]);
  });

  test('a changed set is announced again', () => {
    const s = snapshot({
      issues: [held1, issue(B, { state: 'on_hold' })],
      orders: [order(1, 'stuck')],
      stuckSeen: { 1: hangingIds([...hanging]) },
    });
    expect(ends(plan(s))).toMatchObject([{ kind: 'order_stuck', notify: true }]);
  });

  test('a set that only shrinks is not announced again', () => {
    const s = snapshot({
      issues: [held1],
      orders: [order(1, 'stuck')],
      stuckSeen: { 1: [A, B] },
    });
    expect(ends(plan(s))).toMatchObject([{ kind: 'order_stuck', seen: [A], notify: false }]);
  });

  test('a hang that only waits on decisions is not announced, the question already was', () => {
    const s = snapshot({
      issues: [issue(A, { state: 'blocked', assignee: 'bs-w1', blocked_by: ['bck-0000x'] })],
      blockers: [decision('bck-0000x', A)],
    });
    expect(ends(plan(s))).toMatchObject([{ kind: 'order_stuck', notify: false }]);
  });

  test('a decision inside the order is no news either, the issue waiting on it names it', () => {
    const s = snapshot({
      issues: [
        issue(A, { state: 'blocked', assignee: 'bs-w1', blocked_by: ['bck-0000x'] }),
        decision('bck-0000x', A),
      ],
    });
    expect(ends(plan(s))).toMatchObject([{ kind: 'order_stuck', notify: false }]);
  });

  test('a new issue on hold is announced even when the others were seen', () => {
    const s = snapshot({
      issues: [held1, issue(B, { state: 'on_hold' })],
      orders: [order(1, 'stuck')],
      stuckSeen: { 1: [A, 'bck-0000z'] },
    });
    expect(ends(plan(s))).toMatchObject([{ kind: 'order_stuck', seen: [A, B], notify: true }]);
  });

  test('a stuck order that moves again goes back to active and claims in the same tick', () => {
    const s = snapshot({ issues: [issue(A)], orders: [order(1, 'stuck')] });
    const actions = plan(s);
    expect(ends(actions)).toEqual([{ rule: '2.11', kind: 'order_active', order: 1 }]);
    expect(claims(actions)).toMatchObject([{ slot: 'bs-w1', orders: [1] }, { slot: 'bs-w2' }]);
  });

  test('a stopped or done order gets nothing', () => {
    const s = snapshot({
      orders: [order(1, 'stopped'), order(2, 'done')],
      orderIssues: { 1: [], 2: [] },
    });
    expect(ends(plan(s))).toEqual([]);
  });

  test('a running order gets nothing', () => {
    expect(ends(plan(snapshot({ issues: [issue(A)] })))).toEqual([]);
  });
});

describe('expect', () => {
  test('every issue action carries the planned view; a booking this tick updates later ones', () => {
    const i = held(A, { status: 'failed', phase: 'build', attempts: 1, round: 2 });
    const actions = forIssue(planTick(snapshot({ issues: [i], runs: [run(A)] }), planCtx()), A);
    expect(actions).toMatchObject([
      {
        kind: 'kill',
        attempts: 2,
        expect: { state: 'in_progress', status: 'failed', attempts: 1, round: 2 },
      },
      {
        kind: 'escalate',
        expect: { state: 'in_progress', status: 'failed', attempts: 2, round: 2 },
      },
    ]);
  });

  test('an issue the snapshot no longer sees and actions without issue carry none', () => {
    const actions = planTick(
      snapshot({ issues: [], runs: [run(A)], mergeJobs: [mergeJob(1, B, 'running')] }),
      planCtx(),
    );
    expect(kinds(actions)).toEqual(expect.arrayContaining(['kill', 'requeue_job', 'claim']));
    expect(actions.map((a) => a.expect)).toEqual(actions.map(() => undefined));
  });
});

describe('asking and parked (rueckfragen.md §2.4, §2.5)', () => {
  const Q = 'bck-0000q';
  /** Die offene Frage des Workers an die Triage. */
  const question = (state: Issue['state'] = 'todo') =>
    typedDecision(Q, {
      state,
      ...(state === 'done' ? { chosen: 'a' } : {}),
      assignee: 'bs-triage',
      creator: 'bs-w1',
      props: { 'backstube.asked_by': A },
    });
  /** Das Arbeits-Issue, das auf die Frage wartet. */
  const work = (over: Partial<Issue> = {}, status = 'asking') =>
    issue(A, {
      state: 'blocked',
      assignee: 'bs-w1',
      blocked_by: [Q],
      bs: { status, phase: 'build', attempts: 1 },
      ...over,
    });
  const cfg = (liveWait: number, extra: Record<string, unknown> = {}) =>
    planConfig({ questions: { live_wait_min: liveWait }, ...extra });
  /** Eine Session, die seit `since` fragt; ohne `live` lebt sie. */
  const asking = (since: string, over: Partial<RunRow> = {}) =>
    run(A, { asking_since: since, ...over });
  const at = (iso: string) => new Date(iso).toISOString();
  const s = (o: { issues?: Issue[]; runs?: RunRow[]; live?: string[]; unblockable?: string[] }) =>
    snapshot({
      issues: o.issues ?? [work(), question()],
      orderIssues: { 1: [A] },
      runs: o.runs ?? [],
      ...(o.live === undefined ? {} : { live: o.live }),
      unblockable: o.unblockable ?? [],
    });

  test('inside the live window nothing happens to the issue; the triage starts', () => {
    // live_wait_min − 1 Minuten nach dem Eingang.
    const actions = plan(s({ runs: [asking(at('2026-06-01T11:31:00Z'))] }), cfg(30));
    expect(forIssue(actions, A)).toEqual([]);
    expect(actions).toContainEqual(
      expect.objectContaining({ rule: '3.5', kind: 'start_triage', issue: Q }),
    );
  });

  test('at the end of the window the session is parked with its handle', () => {
    const r = asking(at('2026-06-01T11:30:00Z'));
    expect(forIssue(plan(s({ runs: [r] }), cfg(30)), A)).toEqual([
      { rule: '2.7', kind: 'park', issue: A, run: r.id, handle: 'h-bck-0000a', reason: 'window' },
    ]);
  });

  test('live_wait_min 0 parks in the first tick, and the triage starts in the same plan', () => {
    const r = asking(at('2026-06-01T12:00:00Z'));
    const actions = plan(s({ runs: [r] }), cfg(0));
    expect(forIssue(actions, A)).toMatchObject([{ kind: 'park', reason: 'window' }]);
    expect(actions).toContainEqual(
      expect.objectContaining({ rule: '3.5', kind: 'start_triage', issue: Q }),
    );
  });

  test('an asking session longer than phase_timeout_min does not stall', () => {
    const r = asking(at('2026-06-01T11:45:00Z'), { started_at: INSTANCE });
    const actions = plan(s({ runs: [r] }), cfg(120, { limits: { phase_timeout_min: 30 } }));
    expect(forIssue(actions, A)).toEqual([]);
  });

  test('the asked time does not count towards phase_timeout_min', () => {
    const i = held(A, { status: 'running', phase: 'build' });
    const r = run(A, { started_at: INSTANCE });
    const timed = (askedMs: number) =>
      plan(
        snapshot({ issues: [i], runs: [r], askedMs: { [r.id]: askedMs * 60_000 } }),
        cfg(120, { limits: { phase_timeout_min: 60 } }),
      );
    // 10:00 + 60 + 100 Minuten liegt nach 12:00, 10:00 + 60 + 50 davor.
    expect(forIssue(timed(100), A)).toEqual([]);
    expect(kinds(forIssue(timed(50), A))).toEqual(['stall']);
  });

  test('an asking run of an earlier instance is parked without handle and without a crash', () => {
    const r = asking(STALE, { started_at: STALE });
    const actions = planTick(s({ runs: [r], live: [] }), planCtx(cfg(120)));
    expect(forIssue(actions, A)).toEqual([
      {
        rule: '2.8',
        kind: 'park',
        issue: A,
        run: r.id,
        reason: 'restart',
        expect: { state: 'blocked', status: 'asking', attempts: 1, round: 0 },
      },
    ]);
  });

  test('an asking run of this instance whose session died is parked as lost', () => {
    const r = asking(at('2026-06-01T11:45:00Z'));
    expect(forIssue(plan(s({ runs: [r], live: [] }), cfg(120)), A)).toEqual([
      { rule: '2.8', kind: 'park', issue: A, run: r.id, reason: 'lost' },
    ]);
  });

  test.each(['on_hold', 'cancelled', 'rejected'] as const)(
    'a work issue on %s with an asking session is parked, not killed',
    (state) => {
      const r = asking(at('2026-06-01T11:45:00Z'));
      const i = work({ state, blocked_by: undefined });
      expect(forIssue(plan(s({ issues: [i, question()], runs: [r] }), cfg(120)), A)).toEqual([
        { rule: '2.1', kind: 'park', issue: A, run: r.id, handle: 'h-bck-0000a', reason: 'human' },
      ]);
    },
  );

  test('a status changed by hand does not kill an asking session (2.2)', () => {
    const r = asking(at('2026-06-01T11:45:00Z'));
    const i = work({}, 'done');
    expect(forIssue(plan(s({ issues: [i, question()], runs: [r] }), cfg(120)), A)).toEqual([]);
  });

  test('all questions settled, the session lives → resume with the answer, no kill', () => {
    const r = asking(at('2026-06-01T11:45:00Z'));
    const actions = plan(
      s({ issues: [work(), question('done')], runs: [r], unblockable: [A] }),
      cfg(120),
    );
    expect(forIssue(actions, A)).toEqual([
      {
        rule: '2.5',
        kind: 'resume',
        issue: A,
        resetAttempts: false,
        resetRound: false,
        clearWaiting: false,
        answer: { run: r.id, handle: 'h-bck-0000a' },
      },
    ]);
  });

  test('answered at the end of the window: the answer wins over parking', () => {
    const r = asking(at('2026-06-01T11:30:00Z'));
    const actions = plan(
      s({ issues: [work(), question('done')], runs: [r], unblockable: [A] }),
      cfg(30),
    );
    expect(forIssue(actions, A)).toMatchObject([{ kind: 'resume', answer: { run: r.id } }]);
  });

  test('still unanswered after the end of the window although unblocked: the session is parked', () => {
    // Die Antwort blieb aus, etwa ohne offenen Aufruf (`no_open_call`); sonst stünde Regel 2.5 ewig an.
    const r = asking(at('2026-06-01T11:29:59Z'));
    const actions = plan(
      s({ issues: [work(), question('done')], runs: [r], unblockable: [A] }),
      cfg(30),
    );
    expect(forIssue(actions, A)).toMatchObject([{ rule: '2.7', kind: 'park', reason: 'window' }]);
  });

  test('asking without a run row → resume that clears the status', () => {
    const actions = plan(s({ issues: [work(), question('done')], unblockable: [A] }), cfg(120));
    expect(forIssue(actions, A)).toEqual([
      {
        rule: '2.5',
        kind: 'resume',
        issue: A,
        resetAttempts: false,
        resetRound: false,
        clearWaiting: true,
      },
    ]);
  });

  test('parked and answered → resume clears waiting; next tick the same phase starts before any claim', () => {
    const parked = asking(at('2026-06-01T11:30:00Z'), {
      status: 'parked',
      asking_since: null,
      ended_at: at('2026-06-01T11:50:00Z'),
    });
    const two = cfg(120, { slots: ['bs-w1', 'bs-w2'] });
    const first = plan(
      s({ issues: [work({}, 'waiting'), question('done')], runs: [parked], unblockable: [A] }),
      two,
    );
    expect(forIssue(first, A)).toMatchObject([{ rule: '2.5', kind: 'resume', clearWaiting: true }]);
    expect(forIssue(first, A)[0]).not.toHaveProperty('answer');

    const resumed = issue(A, {
      state: 'in_progress',
      assignee: 'bs-w1',
      bs: { phase: 'build', attempts: 1 },
    });
    const next = plan(
      snapshot({ issues: [resumed], orderIssues: { 1: [A] }, runs: [parked] }),
      two,
    );
    const start = next.findIndex((a) => a.kind === 'start_phase');
    expect(next[start]).toMatchObject({
      rule: '3.1',
      issue: A,
      slot: 'bs-w1',
      plan: { phase: { name: 'build' } },
      resetAttempts: false,
    });
    const claim = next.findIndex((a) => a.kind === 'claim');
    expect(claim).toBeGreaterThan(start);
  });
});
