import type { Issue } from '../../core/schemas.ts';
import type { Action, PlanContext } from '../actions.ts';
import type { LoopConfig } from '../config.ts';
import type { OrderRow, RunRow } from '../db/tables.ts';
import type { LoopSnapshot } from '../snapshot.ts';
import { backstubeView, type StartPlan } from '../workflows.ts';

/**
 * Begriffe, die mehrere Regeln teilen. *Gehalten* heißt: Assignee ist ein Slot aus `cfg.slots`,
 * State `in_progress` oder `review`. *Session* heißt: ein Run auf `running`, dessen Session lebt.
 */

export function isHeld(issue: Issue, cfg: LoopConfig): boolean {
  return (
    issue.assignee !== undefined &&
    cfg.slots.includes(issue.assignee) &&
    (issue.state === 'in_progress' || issue.state === 'review')
  );
}

export type Session = RunRow & { handle: string };

/** Alle lebenden Sessions des Snapshots. */
export function sessions(s: LoopSnapshot): Session[] {
  return s.runs.filter(
    (r): r is Session => r.status === 'running' && r.handle !== null && s.live.has(r.id),
  );
}

export function hasSession(s: LoopSnapshot, issueId: string): boolean {
  return sessions(s).some((r) => r.issue_id === issueId);
}

/** Der jüngste Run eines Issues, gleich welcher Status. */
export function lastRun(s: LoopSnapshot, issueId: string): RunRow | undefined {
  let last: RunRow | undefined;
  for (const r of s.runs) {
    if (r.issue_id !== issueId) continue;
    if (
      last === undefined ||
      r.started_at > last.started_at ||
      (r.started_at === last.started_at && r.id > last.id)
    ) {
      last = r;
    }
  }
  return last;
}

/** Der jüngste Run, wenn er auf `running` steht und von einer früheren Instanz stammt (Regel 2.8). */
export function staleRun(s: LoopSnapshot, issueId: string): RunRow | undefined {
  const last = lastRun(s, issueId);
  if (last === undefined || last.status !== 'running' || s.live.has(last.id)) return undefined;
  return Date.parse(last.started_at) < Date.parse(s.instanceStartedAt) ? last : undefined;
}

/** Der Auftrag mit der kleinsten ID, in dessen Umfang das Issue liegt. */
export function orderOf(s: LoopSnapshot, issueId: string): OrderRow | undefined {
  return [...s.orders]
    .sort((a, b) => a.id - b.id)
    .find((o) => s.orderIssues.get(o.id)?.includes(issueId));
}

/** Gehalten und von dieser Regel zu bearbeiten: nicht schon belegt, nicht `backstube.skip`. */
export function heldCandidates(s: LoopSnapshot, p: PlanContext): [string, Issue][] {
  return [...s.issues].filter(
    ([id, issue]) => !p.touched.has(id) && isHeld(issue, p.cfg) && !backstubeView(issue).skip,
  );
}

/** Identität der Session, die eine Phase ausführt. */
export function identityOf(plan: StartPlan, issue: Issue, cfg: LoopConfig): string {
  return plan.phase.role === 'reviewer' ? cfg.reviewer : (issue.assignee as string);
}

/**
 * Belegte Identitäten: lebende Sessions (auch solche, die dieser Tick beendet, denn ein Start
 * verlässt sich nicht auf das Gelingen des Beendens) und geplante Starts.
 */
export function busyIdentities(s: LoopSnapshot, planned: readonly Action[]): Set<string> {
  const busy = new Set(sessions(s).map((r) => r.slot));
  for (const a of planned) {
    if (a.kind === 'start_phase' || a.kind === 'restart' || a.kind === 'claim') busy.add(a.slot);
  }
  return busy;
}

const OPEN_JOB = ['pending', 'running', 'gated'];

export function hasOpenMergeJob(s: LoopSnapshot, issueId: string): boolean {
  return s.mergeJobs.some((j) => j.issue_id === issueId && OPEN_JOB.includes(j.status));
}
