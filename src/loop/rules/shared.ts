import type { Issue } from '../../core/schemas.ts';
import type { Action, PlanContext } from '../actions.ts';
import type { LoopConfig, WorkflowDef } from '../config.ts';
import { type FailureRow, OPEN_JOB, type OrderRow, type RunRow } from '../db/tables.ts';
import { classify } from '../merge/fingerprint.ts';
import type { LoopSnapshot } from '../snapshot.ts';
import {
  backstubeView,
  INTEGRATE_PHASE,
  mainRepoRef,
  pickWorkflow,
  previousPhase,
  type StartPlan,
} from '../workflows.ts';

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

/** Der jüngste Run eines Issues, gleich welcher Status; bei gleicher Startzeit die größere ID. */
export function latestRun(runs: readonly RunRow[], issueId: string): RunRow | undefined {
  let last: RunRow | undefined;
  for (const r of runs) {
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

/** Der jüngste Run eines Issues, gleich welcher Status. */
export function lastRun(s: LoopSnapshot, issueId: string): RunRow | undefined {
  return latestRun(s.runs, issueId);
}

/**
 * Der jüngste Run, aus dem die Zähler eines Starts folgen. Ein Run ohne Handle, der nicht
 * `backstube.session` ist, hat nie eine Session getragen: Rest eines Absturzes zwischen Run-Zeile
 * und Backlog-Write. Er zählt nicht, sonst verfälschte er `resetAttempts` und `bumpRound`.
 */
export function countedRun(runs: readonly RunRow[], issue: Issue): RunRow | undefined {
  const session = backstubeView(issue).session;
  return latestRun(
    runs.filter((r) => r.handle !== null || r.id === session),
    issue.id as string,
  );
}

/**
 * Kehrt das Issue nach »changes« eines Reviewers zurück? Der jüngste gezählte Run war eine Phase
 * mit `role: reviewer`, und `plan` startet deren Vorgänger (`backstube.md §2.5.2`).
 */
export function returnsAfterReview(
  issue: Issue,
  runs: readonly RunRow[],
  plan: StartPlan,
  workflows: Map<string, WorkflowDef>,
): boolean {
  const last = countedRun(runs, issue);
  if (last === undefined) return false;
  const wf = workflows.get(plan.workflow) as WorkflowDef;
  const reviewed = wf.phases.find((ph) => ph.name === last.phase)?.role === 'reviewer';
  return reviewed && previousPhase(wf, last.phase)?.name === plan.phase.name;
}

/**
 * Zähler eines Starts (Regel 3.1, auch nach einem Claim): `resetAttempts`, wenn die Phase eine
 * andere ist als die des letzten gezählten Runs, ohne Run, wenn nichts Gescheitertes vorliegt
 * (nach einem Verlust von `state.db` bleiben die Zähler, §2.9.4); `bumpRound` nach »changes«.
 */
export function startFlags(
  issue: Issue,
  runs: readonly RunRow[],
  plan: StartPlan,
  workflows: Map<string, WorkflowDef>,
): { resetAttempts: boolean; bumpRound: boolean } {
  const view = backstubeView(issue);
  const failed = view.status === 'failed' || view.status === 'stalled';
  const last = countedRun(runs, issue);
  return {
    resetAttempts: last === undefined ? !failed : last.phase !== plan.phase.name,
    bumpRound: returnsAfterReview(issue, runs, plan, workflows),
  };
}

/** Rollen der Backstube, deren Arbeitskopien der Snapshot liest. */
export function roles(cfg: LoopConfig): Set<string> {
  return new Set([...cfg.slots, cfg.reviewer, ...(cfg.triage === null ? [] : [cfg.triage])]);
}

/**
 * Die Identität, deren Arbeitskopie einen Abschluss zuerst sieht: die des jüngsten Runs (bei
 * Review-Phasen der Reviewer), sonst der Assignee. Dieselbe Wahl trifft `buildSnapshot` für
 * `slotViews`.
 */
export function viewIdentity(
  runs: readonly RunRow[],
  issue: Issue,
  cfg: LoopConfig,
): string | undefined {
  const ran = latestRun(runs, issue.id as string)?.slot;
  return ran !== undefined && roles(cfg).has(ran) ? ran : issue.assignee;
}

const SETTLED = ['done', 'failed', 'waiting'];

/** Zeigt die Arbeitskopie der Identität schon einen Abschluss, den `backstube` noch nicht hat? */
export function settledInView(s: LoopSnapshot, issueId: string): boolean {
  const seen = s.slotViews.get(issueId);
  const status = seen === undefined ? undefined : backstubeView(seen).status;
  return status !== undefined && SETTLED.includes(status);
}

/**
 * Der jüngste Run, wenn er auf `running` steht und seine Session nicht mehr leben kann (Regel 2.8):
 * Er stammt von einer früheren Instanz, oder er hat keinen Handle und ist nie gespawnt, weil der
 * Start vorher abbrach (etwa am Push der Start-Props). Beides ist kein Fehlversuch der Phase.
 */
export function staleRun(s: LoopSnapshot, issueId: string): RunRow | undefined {
  const last = lastRun(s, issueId);
  if (last === undefined || last.status !== 'running' || s.live.has(last.id)) return undefined;
  if (last.handle === null) return last;
  return Date.parse(last.started_at) < Date.parse(s.instanceStartedAt) ? last : undefined;
}

/**
 * Der jüngste Run, wenn Regel 2.1 ihn beendet hat (`killed` mit Handle): Der Mensch hat das Issue
 * angehalten oder umgesetzt, `backstube.status` steht noch auf `running`. Kehrt es zu einem Slot
 * zurück, ist das kein Fehlversuch der Phase; Regel 2.8 startet sie neu.
 */
export function overruledRun(s: LoopSnapshot, issueId: string): RunRow | undefined {
  const last = lastRun(s, issueId);
  return last?.status === 'killed' && last.handle !== null ? last : undefined;
}

/** Der Run, nach dem Regel 2.8 die Phase neu startet: `staleRun` oder `overruledRun`. */
export function restartableRun(s: LoopSnapshot, issueId: string): RunRow | undefined {
  return staleRun(s, issueId) ?? overruledRun(s, issueId);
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
    if (
      a.kind === 'start_phase' ||
      a.kind === 'restart' ||
      a.kind === 'start_integrate' ||
      a.kind === 'claim' ||
      a.kind === 'claim_close'
    ) {
      busy.add(a.slot);
    }
  }
  return busy;
}

/**
 * Hat das Issue einen Merge-Job, der läuft oder laufen wird? Ein Job, dessen Ausführungsstrang
 * noch lebt, zählt auch mit einem Endstand: Er schreibt das Issue womöglich gerade fertig.
 */
export function hasOpenMergeJob(s: LoopSnapshot, issueId: string): boolean {
  return s.mergeJobs.some(
    (j) => j.issue_id === issueId && (OPEN_JOB.includes(j.status) || s.activeJobs.has(j.id)),
  );
}

/**
 * Die anstehende `integrate`-Runde eines Issues (`backstube.md §2.7.1`): die jüngste Zeile in
 * `failures` ohne `feedback`, die zum jüngsten Merge-Job des Issues gehört. Eine Zeile eines
 * älteren Jobs ist überholt. Eine Zeile ohne Job (Konflikt beim frischen Stand, §2.6.1) steht nur
 * an, solange das Issue auf Phase `integrate` steht und kein später eingestellter Job sie überholt
 * hat: Hat der Mensch das Issue an der Runde vorbei weitergesetzt, hielte sie sonst die Phase
 * `merge` und jede spätere `integrate`-Runde fest.
 */
export function pendingFailure(s: LoopSnapshot, issueId: string): FailureRow | undefined {
  let job: { id: number; created_at: string } | undefined;
  for (const j of s.mergeJobs) if (j.issue_id === issueId && (job?.id ?? -1) < j.id) job = j;
  const issue = s.issues.get(issueId);
  const integrating = issue !== undefined && backstubeView(issue).phase === INTEGRATE_PHASE.name;
  let found: FailureRow | undefined;
  for (const f of s.failures) {
    if (f.issue_id !== issueId || f.feedback !== null) continue;
    const current =
      f.merge_job_id === null
        ? integrating && (job === undefined || job.created_at <= f.created_at)
        : f.merge_job_id === job?.id;
    if (!current) continue;
    if (found === undefined || f.id > found.id) found = f;
  }
  return found;
}

/** Was Regel 2.4 an einer anstehenden Zeile in `failures` erkennt (`backstube.md §2.7.4`). */
export type FailureEscalation = {
  reason: 'integrate_rounds' | 'repeated' | 'oscillation';
  failure: FailureRow;
};

/**
 * Die drei Grenzen aus `backstube.md §2.7.4` an der anstehenden, noch nicht eskalierten Zeile:
 * Wiederholung und Oszillation gegen alle früheren Zeilen des Issues, dann die Rundengrenze
 * (`round` der Zeile über `limits.integrate_rounds`, also `backstube.round` beim Scheitern
 * mindestens die Grenze). Verglichen wird in der Reihenfolge des Entstehens (`id`), nicht nach
 * `round`: Nach einem Fortsetzen mit `backstube.round: 0` beginnen die Runden von vorn, und »die
 * vorige Runde« ist die zuletzt entstandene Zeile.
 */
export function failureEscalation(
  s: LoopSnapshot,
  issueId: string,
  cfg: LoopConfig,
): FailureEscalation | undefined {
  const failure = pendingFailure(s, issueId);
  if (failure === undefined || s.escalatedFailures.has(failure.id)) return undefined;
  const earlier = s.failures
    .filter((f) => f.issue_id === issueId && f.id < failure.id)
    .sort((a, b) => a.id - b.id)
    .map((f, n) => ({ round: n, fingerprint: f.fingerprint }));
  const verdict = classify(failure.fingerprint, earlier);
  if (verdict !== undefined) return { reason: verdict, failure };
  if (failure.round > cfg.limits.integrate_rounds) return { reason: 'integrate_rounds', failure };
  return undefined;
}

/** Steht eine schon eskalierte Zeile an? Dann startet nach der Antwort ihre `integrate`-Runde. */
export function escalatedFailurePending(s: LoopSnapshot, issueId: string): boolean {
  const failure = pendingFailure(s, issueId);
  return failure !== undefined && s.escalatedFailures.has(failure.id);
}

/**
 * Name des Haupt-Repos eines Issues (`mainRepoRef` ohne Ref). Verlangt sein Workflow `repo: none`,
 * hat es keins. Wirft nie, auch nicht bei einem ungültigen Namen: Der Planer bricht nicht ab.
 */
export function repoOf(
  issue: Issue,
  order: OrderRow | undefined,
  cfg: LoopConfig,
  workflows: Map<string, WorkflowDef>,
): string | undefined {
  const workflow = pickWorkflow(backstubeView(issue), order, cfg).workflow;
  if (workflows.get(workflow)?.repo === 'none') return undefined;
  return mainRepoRef(issue)?.split('@')[0];
}

/**
 * Hält die Notbremse den Dispatch für dieses Issue an (`backstube.md §2.6.5`)? Ja, wenn alles
 * pausiert ist oder sein Repo; ein Issue ohne Repo hält nur die globale Pause an.
 */
export function dispatchPaused(s: LoopSnapshot, issue: Issue, p: PlanContext): boolean {
  if (s.paused.all) return true;
  if (s.paused.repos.length === 0) return false;
  const repo = repoOf(issue, orderOf(s, issue.id as string), p.cfg, p.workflows);
  return repo !== undefined && s.paused.repos.includes(repo);
}

/**
 * Das Repo, dessen Clone die Session des Issues direkt nutzt: der Workflow des Issues hat
 * `cwd: repo` und ein Haupt-Repo (`backstube.md §2.5.3`, Modus `repo`). Sonst `undefined`.
 */
export function cloneRepoOf(
  issue: Issue,
  order: OrderRow | undefined,
  cfg: LoopConfig,
  workflows: Map<string, WorkflowDef>,
): string | undefined {
  const workflow = pickWorkflow(backstubeView(issue), order, cfg).workflow;
  if (workflows.get(workflow)?.cwd !== 'repo') return undefined;
  return repoOf(issue, order, cfg, workflows);
}

/**
 * Belegt eine andere Session im Modus `repo` schon den Clone, den dieses Issue bräuchte? Weil dort
 * auch der Mensch arbeitet, läuft je Repo höchstens eine solche Session (`backstube.md §2.5.3`).
 * Ein anderes Issue desselben Haupt-Repos mit lebender Session oder mit einem in diesem Tick
 * geplanten Start belegt ihn, sofern beide Workflows `cwd: repo` haben. Ein Issue ohne Repo oder
 * mit anderem Modus ist nie betroffen.
 */
export function repoModeBusy(
  s: LoopSnapshot,
  issue: Issue,
  p: Pick<PlanContext, 'cfg' | 'workflows' | 'planned'>,
): boolean {
  const repo = cloneRepoOf(issue, orderOf(s, issue.id as string), p.cfg, p.workflows);
  if (repo === undefined) return false;
  const others = new Set(sessions(s).map((r) => r.issue_id));
  for (const a of p.planned) {
    if (
      a.kind === 'start_phase' ||
      a.kind === 'restart' ||
      a.kind === 'start_integrate' ||
      a.kind === 'claim_close'
    ) {
      others.add(a.issue);
    }
  }
  const own = issue.id as string;
  others.delete(own);
  // Ein Issue mit Neustart in Aussicht (Regel 2.8) belegt den Clone schon, auch wenn der Neustart
  // wartet (belegte Identität, Pause). Damit zwei solche Issues nicht aufeinander warten, zählt
  // das mit der kleineren ID; sein Neustart wartet dann auf eine lebende Session, nicht umgekehrt.
  for (const [id, other] of s.issues) {
    const pending =
      id < own &&
      isHeld(other, p.cfg) &&
      !backstubeView(other).skip &&
      backstubeView(other).status === 'running' &&
      restartableRun(s, id) !== undefined;
    if (pending) others.add(id);
  }
  for (const id of others) {
    const other = s.issues.get(id);
    if (other === undefined) continue;
    if (cloneRepoOf(other, orderOf(s, id), p.cfg, p.workflows) === repo) return true;
  }
  return false;
}

/**
 * Slots, die ein eigenes Issue noch braucht: ein gehaltenes `in_progress`-Issue (auch ohne Session)
 * und ein Issue, das dieser Tick fortsetzt. `backe next` lieferte einem solchen Slot sonst sein
 * eigenes Issue zuerst (`backe.md §2.22`); ein zweites Issue bekäme er nie.
 */
export function reservedSlots(s: LoopSnapshot, planned: readonly Action[]): Set<string> {
  const reserved = new Set<string>();
  for (const issue of s.issues.values()) {
    if (issue.assignee === undefined || backstubeView(issue).skip) continue;
    if (issue.state === 'in_progress') reserved.add(issue.assignee);
  }
  for (const a of planned) {
    const assignee = a.kind === 'resume' ? s.issues.get(a.issue)?.assignee : undefined;
    if (assignee !== undefined) reserved.add(assignee);
  }
  return reserved;
}
