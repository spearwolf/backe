import type { Action, Rule } from '../actions.ts';
import { holdText } from '../backlog-texts.ts';
import { backstubeView, resolveStart } from '../workflows.ts';
import {
  busyIdentities,
  dispatchPaused,
  hasOpenMergeJob,
  hasSession,
  heldCandidates,
  identityOf,
  orderOf,
  pendingFailure,
  repoModeBusy,
  startFlags,
} from './shared.ts';

/**
 * Regel 3.1 aus `backstube.md §2.9.3`: erst fertig machen. Ein gehaltenes Issue ohne Session
 * startet die Phase aus `backstube.phase`: ohne Status die aktuelle, nach `done` die, auf die der
 * Worker schon weitergesetzt hat, nach `failed` oder `stalled` mit Restbudget dieselbe. Eine
 * Phase mit `role: reviewer` läuft als `cfg.reviewer`, sofern der frei ist; jede Identität trägt
 * eine Session (§2.2). Die Merge-Phase stellt einen Job ein, sofern keiner offen ist und keine
 * `integrate`-Runde aus dem jüngsten Job ansteht (`pendingFailure`).
 *
 * Im Modus `repo` startet die Phase nur, wenn kein anderes Issue desselben Repos eine Session hat
 * oder in diesem Tick startet (`repoModeBusy`); sie wartet auf den nächsten Tick.
 *
 * Die Zähler (`resetAttempts`, `bumpRound`) leitet `startFlags` ab. Hält die Notbremse den
 * Dispatch für das Issue an (`dispatchPaused`), plant die Regel dafür nichts.
 */
export const continuePhases: Rule = (s, p) => {
  const out: Action[] = [];
  const busy = busyIdentities(s, p.planned);
  for (const [id, issue] of heldCandidates(s, p)) {
    if (hasSession(s, id) || dispatchPaused(s, issue, p)) continue;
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
      // Nach `conflict` oder `verify_failed` steht erst die `integrate`-Runde an (§2.6.4).
      const queued = hasOpenMergeJob(s, id) || pendingFailure(s, id) !== undefined;
      if (!queued) out.push({ rule: '3.1', kind: 'enqueue_merge', issue: id });
      continue;
    }
    const slot = identityOf(plan, issue, p.cfg);
    if (busy.has(slot) || repoModeBusy(s, issue, { ...p, planned: [...p.planned, ...out] }))
      continue;
    busy.add(slot);
    out.push({
      rule: '3.1',
      kind: 'start_phase',
      issue: id,
      slot,
      plan,
      ...startFlags(issue, s.runs, plan, p.workflows),
    });
  }
  return out;
};
