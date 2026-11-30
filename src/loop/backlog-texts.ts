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

/** Titel der Freigabe-Entscheidung eines Merge-Jobs (`backstube.md §2.6.5`, Freigabe je Job). */
export function mergeApprovalTitle(issue: string): string {
  return `Merge ${issue}?`;
}

export type MergeApprovalText = {
  issue: string;
  /** Pfade, die ein Gate ausgelöst haben; fehlt bei `backstube.merge: manual`. */
  paths?: readonly string[];
  manual: boolean;
};

/** Body der Freigabe-Entscheidung im Format der Entscheidungsvorlage (`backe.md §2.25`). */
export function mergeApprovalBody(a: MergeApprovalText): string {
  const trigger = a.manual
    ? `${a.issue} is set to backstube.merge: manual, so the Backstube asks before merging it.`
    : `The change of ${a.issue} touches gated paths:\n${(a.paths ?? []).map((p) => `- ${p}`).join('\n')}`;
  const merge = a.manual
    ? '- merge: merge the change as it is.'
    : '- merge (recommended if the listed paths look intended): merge the change as it is.';
  const tipping = a.manual
    ? ''
    : '\n\nTipping point: if the listed paths should not change in this issue, choose hold.';
  return [
    `Question: Merge the change of ${a.issue} into the target branch?`,
    `Trigger: ${trigger}`,
    `Options:\n${merge}\n- hold: merge nothing; ${a.issue} goes on_hold until you resume it.`,
  ]
    .join('\n\n')
    .concat(
      tipping,
      `\n\nAnswer: set decision.chosen to merge or hold, then mark this decision done.`,
    );
}

/** Kommentar am Arbeits-Issue, wenn die Freigabe abgelehnt wurde (`backstube.md §2.6.5`). */
export function mergeHeldText(issue: string, decision: string): string {
  return `Merge of ${issue} not approved by decision ${decision}; the issue is on_hold and nothing was merged. Resuming it asks again.`;
}

/** Grund für `on_hold`: Der Issue-Branch bringt nichts mit, was der Ziel-Branch nicht hat. */
export function mergeEmptyBranchText(branch: string, target: string): string {
  return `The branch ${branch} has no changes against the target ${target}; nothing was merged.`;
}

/** Grund für `on_hold`: ohne Remote ist der Ziel-Branch im Clone ausgecheckt (`backstube.md §2.6.3`). */
export function mergeCheckedOutText(target: string, path: string): string {
  return `Auto-merge refused: the repository has no remote and the target ${target} is checked out in ${path}. Check out another branch there, then resume the issue.`;
}

/** Grund für `on_hold` nach `limits.push_retries` abgelehnten Veröffentlichungen (`backstube.md §2.6.3`). */
export function mergePushRejectedText(target: string, attempts: number): string {
  return `Publishing to ${target} was rejected ${attempts} times in a row (limits.push_retries); nothing was merged. Resume the issue to queue it again.`;
}

/**
 * Kommentar zum Abschluss eines Merge-Jobs: Commit und Verify-Ergebnis. `verify` fehlt, wenn die
 * Wiederaufnahme einen schon veröffentlichten Commit fand; veröffentlicht wird nur nach grünem Verify.
 */
export function mergedComment(m: { sha: string; target: string; verify?: number }): string {
  const verify =
    m.verify === undefined
      ? 'found after a restart; it was published only after a green verify'
      : `verify passed (${m.verify} ${m.verify === 1 ? 'command' : 'commands'})`;
  return `Merged into ${m.target} as ${m.sha}; ${verify}.`;
}
