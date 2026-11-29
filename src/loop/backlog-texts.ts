import type { HoldReason } from './workflows.ts';

/** Feste englische Texte für das Backlog; bewusst nicht im i18n-Katalog (locale-unabhängig). */
export function holdText(r: HoldReason): string {
  const d = r.detail;
  switch (r.code) {
    case 'unknown_workflow':
      return `Unknown workflow '${d.workflow}'; known: ${d.known}`;
    case 'unknown_phase':
      return `Unknown phase '${d.phase}' in workflow '${d.workflow}'`;
    case 'unknown_harness':
      return `Unknown harness '${d.harness}'; it is not defined in harnesses`;
    case 'repo_missing':
      return 'The workflow needs a repository; set repos or backstube.repo';
    case 'repo_not_local':
      return `Repository '${d.repo}' has no local path (see backe repo where)`;
    case 'verify_missing':
      return `Repository '${d.repo}' has no verify commands; the merge phase needs them`;
    case 'target_missing':
      return `Repository '${d.repo}' has no default_ref; a worktree branches from the target branch`;
    case 'worktree_failed':
      return `The worktree for repository '${d.repo}' could not be created: ${d.message}`;
    case 'dir_outside':
      return `backstube.dir '${d.dir}' leads out of repository '${d.repo}'; use a path inside it`;
    case 'dir_missing':
      return `backstube.dir '${d.dir}' does not exist in repository '${d.repo}'`;
    case 'local_file_outside':
      return `local_files entry '${d.file}' of repository '${d.repo}' leads out of the worktree`;
    case 'prepare_failed':
      return `Preparing the working directory failed ${d.attempts} times in a row; last error: ${d.message}`;
  }
}

export type EscalationText = {
  issue: string;
  reason: 'attempts' | 'review_rounds';
  count: number;
  limit: number;
};

/** Titel der Entscheidung, mit der die Backstube eskaliert (`backstube.md §2.7.4`). */
export function escalationTitle(issue: string): string {
  return `Issue ${issue} is not making progress`;
}

/** Body der Entscheidung: was die Antwort bewirkt (`backstube.md §2.7.4`, Fortsetzen). */
export function escalationBody(issue: string): string {
  return `The Backstube stopped working on ${issue} and needs a decision. Mark this decision done to let it continue with reset counters; move ${issue} to cancelled or on_hold to stop.`;
}

/** Kommentar am Arbeits-Issue: Grund und Zähler der Eskalation. */
export function escalationComment(e: EscalationText): string {
  return e.reason === 'attempts'
    ? `Escalated: the phase of ${e.issue} failed ${e.count} times (limit: ${e.limit} attempts).`
    : `Escalated: review round ${e.count} of ${e.issue} would reach the limit of ${e.limit} review rounds.`;
}

/** Grund für `on_hold`, wenn die Merge-Phase kein Repo findet. */
export function mergeWithoutRepoText(): string {
  return "Phase 'merge' needs a repository; set repos or backstube.repo";
}
