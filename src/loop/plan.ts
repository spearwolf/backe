import type { Action, PlanContext, Rule } from './actions.ts';
import { budget } from './rules/budget.ts';
import { claim } from './rules/claim.ts';
import { continuePhases } from './rules/continue.ts';
import { crash } from './rules/crash.ts';
import { humanFirst } from './rules/human-first.ts';
import { mergeAbandoned } from './rules/merge-abandoned.ts';
import { phaseEnded } from './rules/phase-ended.ts';
import { restart } from './rules/restart.ts';
import { timeout } from './rules/timeout.ts';
import { unblocked } from './rules/unblocked.ts';
import type { LoopSnapshot } from './snapshot.ts';

/**
 * Reconcile und Dispatch aus `backstube.md §2.9.3` in fester Reihenfolge: 2.1, 2.2, 2.8 (geht
 * 2.3 vor), 2.3, 2.4, 2.5, 2.7, 2.9, dann 3.1 und 3.2.
 */
export const RULES: readonly Rule[] = [
  humanFirst,
  phaseEnded,
  restart,
  crash,
  budget,
  unblocked,
  timeout,
  mergeAbandoned,
  continuePhases,
  claim,
];

/**
 * Der reine Planer: `(Snapshot, jetzt) → Aktionen`, ohne I/O. Jede Regel sieht die Aktionen der
 * früheren und überspringt Issues, für die schon eine geplant ist.
 */
export function planTick(s: LoopSnapshot, p: Omit<PlanContext, 'planned' | 'touched'>): Action[] {
  const planned: Action[] = [];
  const touched = new Set<string>();
  for (const rule of RULES) {
    for (const action of rule(s, { ...p, planned: [...planned], touched: new Set(touched) })) {
      planned.push(action);
      if ('issue' in action) touched.add(action.issue);
    }
  }
  return planned;
}
