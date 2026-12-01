import type { Issue } from '../../core/schemas.ts';
import type { Action, EscalationReason, Rule } from '../actions.ts';
import type { LoopConfig, WorkflowDef } from '../config.ts';
import type { LoopSnapshot } from '../snapshot.ts';
import { backstubeView, resolveStart, resolveWorkflows } from '../workflows.ts';
import { failureEscalation, hasSession, isHeld, orderOf, returnsAfterReview } from './shared.ts';

export type { EscalationReason } from '../actions.ts';

/** Kehrt das Issue nach »changes« eines Reviewers zurück, mit der Phase, die jetzt ansteht? */
export function returnsAfterChanges(
  issue: Issue,
  s: LoopSnapshot,
  cfg: LoopConfig,
  workflows: Map<string, WorkflowDef>,
): boolean {
  const plan = resolveStart(issue, orderOf(s, issue.id as string), cfg, workflows);
  return (
    !('hold' in plan) && !('reset' in plan) && returnsAfterReview(issue, s.runs, plan, workflows)
  );
}

/**
 * Gründe, das Issue nach `backstube.md §2.7.4` zu eskalieren: `attempts` bei einer gescheiterten
 * oder abgelaufenen Phase ohne Restbudget, `review_rounds` statt des Builds nach »changes«, der
 * `round` auf `limits.review_rounds` heben würde (§2.5.2 »Review-Schleife«), und
 * `integrate_rounds`, `repeated` oder `oscillation` an einer anstehenden, noch nicht eskalierten
 * Zeile in `failures` (`failureEscalation`). Regel 2.4 eskaliert damit, Regel 2.5 setzt beim
 * Fortsetzen `round` zurück, wenn ein anderer Grund als `attempts` zutrifft.
 */
export function escalationReasons(
  issue: Issue,
  s: LoopSnapshot,
  cfg: LoopConfig,
  workflows: Map<string, WorkflowDef> = resolveWorkflows(cfg),
): EscalationReason[] {
  const view = backstubeView(issue);
  const reasons: EscalationReason[] = [];
  if (
    (view.status === 'failed' || view.status === 'stalled') &&
    view.attempts >= cfg.limits.attempts
  ) {
    reasons.push('attempts');
  }
  if (
    view.status === 'done' &&
    view.round + 1 >= cfg.limits.review_rounds &&
    returnsAfterChanges(issue, s, cfg, workflows)
  ) {
    reasons.push('review_rounds');
  }
  const failure = failureEscalation(s, issue.id as string, cfg);
  if (failure !== undefined) reasons.push(failure.reason);
  return reasons;
}

/** Der Fehlversuch, den eine frühere Regel dieses Ticks für das Issue bucht, als neuer Zählerstand. */
function bookedAttempts(planned: readonly Action[], issueId: string): number | undefined {
  for (const a of planned) {
    if (a.kind !== 'book_crash' && a.kind !== 'kill' && a.kind !== 'close_run') continue;
    if (a.issue === issueId && a.attempts !== undefined) return a.attempts;
  }
  return undefined;
}

/**
 * Regel 2.4 aus `backstube.md §2.9.3`: Budget erschöpft, Rundengrenze, Wiederholung oder
 * Oszillation. Ein gehaltenes Issue ohne Session
 * eskaliert, auch wenn erst ein Fehlversuch dieses Ticks das Budget aufbraucht (`book_crash`,
 * `kill` oder `close_run` mit `attempts`, dann auch bei noch lebender Session, die derselbe Tick
 * beendet); sonst überspringt die Regel Issues, für die schon eine Aktion geplant ist. `count`
 * ist bei `review_rounds` die Runde, die erreicht wäre.
 */
export const budget: Rule = (s, p) => {
  const out: Action[] = [];
  for (const [id, issue] of s.issues) {
    if (!isHeld(issue, p.cfg) || backstubeView(issue).skip) continue;
    const attempts = bookedAttempts(p.planned, id);
    if (attempts === undefined && (p.touched.has(id) || hasSession(s, id))) continue;
    const effective: Issue =
      attempts === undefined
        ? issue
        : {
            ...issue,
            props: { ...issue.props, 'backstube.status': 'failed', 'backstube.attempts': attempts },
          };
    const [reason] = escalationReasons(effective, s, p.cfg, p.workflows);
    if (reason === undefined) continue;
    const view = backstubeView(effective);
    const order = orderOf(s, id)?.id;
    const orderField = order === undefined ? {} : { order };
    if (reason === 'attempts' || reason === 'review_rounds') {
      const count = reason === 'attempts' ? view.attempts : view.round + 1;
      out.push({ rule: '2.4', kind: 'escalate', issue: id, reason, count, ...orderField });
      continue;
    }
    // Die Zeile, an der der Grund erkannt wurde; `count` ist ihre gescheiterte Runde.
    const { failure } = failureEscalation(s, id, p.cfg) as NonNullable<
      ReturnType<typeof failureEscalation>
    >;
    out.push({
      rule: '2.4',
      kind: 'escalate',
      issue: id,
      reason,
      count: failure.round,
      fingerprint: failure.fingerprint,
      failure: failure.id,
      ...orderField,
    });
  }
  return out;
};
