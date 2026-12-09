import type { Action, Expect, PlanContext, Rule } from './actions.ts';
import { asking } from './rules/asking.ts';
import { budget } from './rules/budget.ts';
import { claim } from './rules/claim.ts';
import { close } from './rules/close.ts';
import { continuePhases } from './rules/continue.ts';
import { crash } from './rules/crash.ts';
import { humanFirst } from './rules/human-first.ts';
import { mergeAbandoned } from './rules/merge-abandoned.ts';
import { mergeQueues } from './rules/merge-queues.ts';
import { orderEnds } from './rules/order-end.ts';
import { phaseEnded } from './rules/phase-ended.ts';
import { questions } from './rules/questions.ts';
import { restart } from './rules/restart.ts';
import { timeout } from './rules/timeout.ts';
import { orphanQuestions, triageDispatch, triageRuns, veto } from './rules/triage.ts';
import { unblocked } from './rules/unblocked.ts';
import type { LoopSnapshot } from './snapshot.ts';
import { backstubeView } from './workflows.ts';

/**
 * Reconcile und Dispatch aus `backstube.md §2.9.3` in fester Reihenfolge: 2.1, offene Rückfragen
 * (2.7, 2.8 nach `rueckfragen.md §2.4`, §2.5), die Triage-Runs
 * (2.1, 2.7, 2.8, 2.13), 2.2, 2.8 (geht 2.3 vor), 2.3, 2.4, 2.5, 2.6, 2.7, 2.9, 2.10, Fragen ohne
 * Triage (2.13), 2.11, 2.12,
 * dann 3.1, 3.2, 3.3 und 3.5.
 */
export const RULES: readonly Rule[] = [
  humanFirst,
  asking,
  triageRuns,
  phaseEnded,
  restart,
  crash,
  budget,
  unblocked,
  close,
  timeout,
  mergeAbandoned,
  veto,
  orphanQuestions,
  orderEnds,
  questions,
  continuePhases,
  claim,
  mergeQueues,
  triageDispatch,
];

/**
 * Was eine Aktion am Issue bucht, so wie eine spätere Aktion desselben Ticks es vorfindet. Jede Art
 * steht hier ausdrücklich: Eine neue Aktion, die bucht, darf die Kette nicht still übergehen.
 */
function afterBooking(e: Expect, a: Action): Expect {
  switch (a.kind) {
    case 'book_crash':
      return { ...e, status: 'failed', attempts: a.attempts };
    case 'stall':
      return { ...e, status: 'stalled', attempts: a.attempts };
    case 'park':
      return e.status === 'asking' || e.status === 'running' ? { ...e, status: 'waiting' } : e;
    case 'kill':
    case 'close_run':
      return {
        ...e,
        ...(a.attempts === undefined ? {} : { attempts: a.attempts }),
        ...(a.failWaiting === true ? { status: 'failed' as const } : {}),
      };
    // Folgt im selben Tick keine Aktion desselben Issues (Regeln überspringen `touched`), oder
    // sie bucht nichts, das eine spätere Aktion vorfände.
    case 'escalate':
    case 'resume':
    case 'restart':
    case 'requeue_job':
    case 'start_job':
    case 'abort_job':
    case 'start_phase':
    case 'start_integrate':
    case 'enqueue_merge':
    case 'split':
    case 'reset_phase':
    case 'hold':
    case 'announce_questions':
    case 'forget_questions':
    case 'claim':
    case 'close_issue':
    case 'claim_close':
    case 'finish_order':
    case 'order_stuck':
    case 'order_active':
    // Die Triage bucht an Fragen nichts, was `Expect` abbildet.
    case 'start_triage':
    case 'end_triage':
    case 'escalate_triage':
    case 'forget_triage':
    case 'orphan_question':
    case 'veto':
      return e;
    default: {
      const unreachable: never = a;
      return unreachable;
    }
  }
}

/**
 * Der reine Planer: `(Snapshot, jetzt) → Aktionen`, ohne I/O. Jede Regel sieht die Aktionen der
 * früheren und überspringt Issues, für die schon eine geplant ist. Jede Aktion mit Issue im
 * Snapshot bekommt `expect`: dessen Stand, fortgeschrieben um die Buchungen früherer Aktionen.
 */
export function planTick(s: LoopSnapshot, p: Omit<PlanContext, 'planned' | 'touched'>): Action[] {
  const planned: Action[] = [];
  const touched = new Set<string>();
  for (const rule of RULES) {
    for (const action of rule(s, { ...p, planned: [...planned], touched: new Set(touched) })) {
      planned.push(action);
      if ('issue' in action) touched.add(action.issue);
      // Das Veto schreibt auch das fragende Issue; keine spätere Regel plant es im selben Tick.
      if (action.kind === 'veto' && action.askedBy !== undefined) touched.add(action.askedBy);
    }
  }
  const expected = new Map<string, Expect>();
  for (const [id, issue] of s.issues) {
    const view = backstubeView(issue);
    expected.set(id, {
      state: issue.state,
      ...(view.status === undefined ? {} : { status: view.status }),
      attempts: view.attempts,
      round: view.round,
    });
  }
  return planned.map((action) => {
    const e = 'issue' in action ? expected.get(action.issue) : undefined;
    if (e === undefined || !('issue' in action)) return action;
    expected.set(action.issue, afterBooking(e, action));
    return { ...action, expect: e };
  });
}
