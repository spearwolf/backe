import type { Action, Rule } from '../actions.ts';
import { holdText } from '../backlog-texts.ts';
import { backstubeView, resolveStart } from '../workflows.ts';
import {
  busyIdentities,
  hasOpenMergeJob,
  hasSession,
  heldCandidates,
  identityOf,
  orderOf,
  settledInView,
  staleRun,
} from './shared.ts';

/**
 * Regel 2.8 aus `backstube.md §2.9.3`: Neustart der Backstube, vor Regel 2.3. Steht der jüngste
 * Run eines gehaltenen Issues auf `running` und stammt von einer früheren Instanz, ist seine
 * Session mit ihr geendet; hat er keinen Handle, ist sie nie gestartet. In beiden Fällen startet
 * die aktuelle Phase neu, `attempts` bleibt. Ist die Identität
 * belegt, wartet der Neustart auf einen späteren Tick; einen Absturz bucht Regel 2.3 dafür nie.
 * Eine Merge-Phase hat keine Session, dort heißt Neustart: den Job wieder einstellen. Zeigt die
 * Arbeitskopie der Identität schon einen Abschluss, fehlt nur dessen Sync: Das erledigt 2.3.
 */
export const restart: Rule = (s, p) => {
  const out: Action[] = [];
  const busy = busyIdentities(s, p.planned);
  for (const [id, issue] of heldCandidates(s, p)) {
    if (backstubeView(issue).status !== 'running' || hasSession(s, id)) continue;
    if (settledInView(s, id)) continue;
    const stale = staleRun(s, id);
    if (stale === undefined) continue;
    const plan = resolveStart(issue, orderOf(s, id), p.cfg, p.workflows);
    if ('hold' in plan) {
      out.push({ rule: '2.8', kind: 'hold', issue: id, reason: holdText(plan.hold) });
      continue;
    }
    if (plan.phase.role === 'backstube') {
      if (!hasOpenMergeJob(s, id)) out.push({ rule: '2.8', kind: 'enqueue_merge', issue: id });
      continue;
    }
    const slot = identityOf(plan, issue, p.cfg);
    if (busy.has(slot)) continue;
    busy.add(slot);
    out.push({ rule: '2.8', kind: 'restart', issue: id, run: stale.id, slot, plan });
  }
  return out;
};
