import type { Action, Rule } from '../actions.ts';
import { holdText } from '../backlog-texts.ts';
import { backstubeView, resolveStart } from '../workflows.ts';
import { returnsAfterChanges } from './budget.ts';
import {
  busyIdentities,
  hasOpenMergeJob,
  hasSession,
  heldCandidates,
  identityOf,
  lastRun,
  orderOf,
} from './shared.ts';

/**
 * Regel 3.1 aus `backstube.md §2.9.3`: erst fertig machen. Ein gehaltenes Issue ohne Session
 * startet die Phase aus `backstube.phase`: ohne Status die aktuelle, nach `done` die, auf die der
 * Worker schon weitergesetzt hat, nach `failed` oder `stalled` mit Restbudget dieselbe. Eine
 * Phase mit `role: reviewer` läuft als `cfg.reviewer`, sofern der frei ist; jede Identität trägt
 * eine Session (§2.2). Die Merge-Phase stellt einen Job ein, sofern keiner offen ist.
 *
 * `resetAttempts` gilt, wenn die Phase eine andere ist als die des letzten Runs; ohne Run, wenn
 * nichts Gescheitertes vorliegt, denn nach einem Verlust von `state.db` bleiben die Zähler (§2.9.4).
 */
export const continuePhases: Rule = (s, p) => {
  const out: Action[] = [];
  const busy = busyIdentities(s, p.planned);
  for (const [id, issue] of heldCandidates(s, p)) {
    if (hasSession(s, id)) continue;
    const view = backstubeView(issue);
    if (view.status === 'running' || view.status === 'waiting') continue;
    const failed = view.status === 'failed' || view.status === 'stalled';
    if (failed && view.attempts >= p.cfg.limits.attempts) continue;
    const plan = resolveStart(issue, orderOf(s, id), p.cfg, p.workflows);
    if ('hold' in plan) {
      out.push({ rule: '3.1', kind: 'hold', issue: id, reason: holdText(plan.hold) });
      continue;
    }
    if (plan.phase.role === 'backstube') {
      if (!hasOpenMergeJob(s, id)) out.push({ rule: '3.1', kind: 'enqueue_merge', issue: id });
      continue;
    }
    const slot = identityOf(plan, issue, p.cfg);
    if (busy.has(slot)) continue;
    busy.add(slot);
    const last = lastRun(s, id);
    out.push({
      rule: '3.1',
      kind: 'start_phase',
      issue: id,
      slot,
      plan,
      resetAttempts: last === undefined ? !failed : last.phase !== plan.phase.name,
      bumpRound: returnsAfterChanges(issue, s, p.cfg, p.workflows),
    });
  }
  return out;
};
