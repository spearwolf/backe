import type { DecisionOption } from '../core/decision.ts';
import type { EscalationReason } from './actions.ts';
import type { OrderReport } from './order-end.ts';
import type { HoldReason } from './workflows.ts';

/** Feste englische Texte für das Backlog; bewusst nicht im i18n-Katalog (locale-unabhängig). */
export function holdText(r: HoldReason): string {
  const d = r.detail;
  switch (r.code) {
    case 'unknown_workflow':
      return `Unknown workflow '${d.workflow}'; known: ${d.known}`;
    case 'unknown_choice':
      return `Unknown value '${d.value}' for process choice '${d.choice}' in backstube.choices; known: ${d.known}`;
    case 'unknown_harness':
      return `Unknown harness '${d.harness}'; it is not defined in harnesses`;
    case 'repo_missing':
      return 'The workflow needs a project repo; set the key "repos" or backstube.repo, or run backe loop start in its clone';
    case 'repo_not_local':
      // Der Hinweis von `backe repo where` (`repo-local.messages.ts`): `repo scan` nur mit `url`.
      return `Project repo '${d.repo}' has no local path on this host; ${d.url === undefined ? '' : 'backe repo scan <directory> or '}backe repo add <path> --name ${d.repo}`;
    case 'verify_missing':
      return `Project repo '${d.repo}' has no verify commands; the merge phase needs them`;
    case 'target_missing':
      return `Project repo '${d.repo}' has no default_ref; a worktree branches from the target branch`;
    case 'target_sprint':
      return "backstube.target 'sprint' is not available yet (backstube.md §2.6.1); remove it or set 'default'";
    case 'worktree_failed':
      return `The worktree for project repo '${d.repo}' could not be created: ${d.message}`;
    case 'dir_outside':
      return `backstube.dir '${d.dir}' leads out of project repo '${d.repo}'; use a path inside it`;
    case 'dir_missing':
      return `backstube.dir '${d.dir}' does not exist in project repo '${d.repo}'`;
    case 'local_file_outside':
      return `local_files entry '${d.file}' of project repo '${d.repo}' leads out of the worktree`;
    case 'prepare_failed':
      return `Preparing the working directory failed ${d.attempts} times in a row; last error: ${d.message}`;
    case 'proposal_not_specified':
      return `Proposal '${d.path}' has status '${d.status}' in the target branch; before the first start the Backstube asks the human to approve it`;
    case 'proposal_declined':
      return `Proposal '${d.path}' was not approved (${d.decision}). Resume this issue to ask again.`;
    case 'proposal_built':
      return `Proposal '${d.path}' is already built; for an extension, add the target state first, then resume the issue`;
    case 'proposal_rejected':
      return `Proposal '${d.path}' is rejected; it cannot be implemented`;
    case 'proposal_missing':
      return `Proposal '${d.path}' does not exist in the target branch; check backstube.proposal`;
    case 'proposal_unreadable':
      return `The status in the head of proposal '${d.path}' is not readable; fix the Status line`;
  }
}

/** Titel der Freigabe eines Proposals im Entwurf (`backstube.md §2.5.7` Punkt 2). */
export function approvalTitle(path: string): string {
  return `Approve proposal ${path}?`;
}

/** Text der Freigabe: was `done` bewirkt und wie man sie verweigert. */
export function approvalBody(issue: string, path: string, status: string): string {
  return `**Question:** May ${issue} start on ${path}?\n\n**Trigger:** ${path} has status '${status}' in the target branch. A draft is not binding yet, so the Backstube asks before the first session of ${issue}.`;
}

/** Optionen der Freigabe (`backstube.md §2.5.7`, `backe.md §2.25`); `approve` ist der Vorschlag. */
export function approvalOptions(issue: string): DecisionOption[] {
  return [
    {
      key: 'approve',
      title: 'Approve the proposal',
      consequence: `The Backstube sets the Status line to 'spezifiziert' in the branch of ${issue} and starts it; the merge brings the change into the target branch.`,
    },
    {
      key: 'decline',
      title: 'Leave it unapproved',
      consequence: `${issue} waits on hold; resuming it asks again.`,
    },
  ];
}

/** Kommentar am Arbeits-Issue, das auf die Freigabe wartet. */
export function approvalComment(decision: string, path: string): string {
  return `Waiting for the approval of proposal '${path}': decision ${decision}.`;
}

/** Commit-Nachricht, mit der die Backstube die Status-Zeile im Branch setzt. */
export function approvalCommit(path: string, decision: string): string {
  return `${path}: spezifiziert (approved in ${decision})`;
}

/** Kommentar am Issue, wenn die Backstube eine unbekannte Phase zurücksetzt (`backstube.md §2.5.1`). */
export function phaseResetComment(from: string, to: string, workflow: string): string {
  return `Phase '${from}' does not exist in workflow '${workflow}'; reset to its first phase '${to}'. No attempt was counted.`;
}

export type EscalationText = {
  issue: string;
  reason: EscalationReason;
  count: number;
  limit: number;
  /** Fingerprint der eskalierten Zeile in `failures` (`integrate_rounds`, `repeated`, `oscillation`). */
  fingerprint?: string;
  /** Feedback-Objekte und Verify-Ausgabe am Issue, auf die der Kommentar verweist. */
  attachments?: readonly string[];
};

/** Eskaliert die Backstube wegen einer Zeile in `failures` (`backstube.md §2.7.4`)? */
const failureReason = (r: EscalationReason): boolean =>
  r === 'integrate_rounds' || r === 'repeated' || r === 'oscillation';

/** Titel der Entscheidung, mit der die Backstube eskaliert (`backstube.md §2.7.4`). */
export function escalationTitle(issue: string): string {
  return `Issue ${issue} is not making progress`;
}

/** Body der Entscheidung: was die Antwort bewirkt (`backstube.md §2.7.4`, Fortsetzen). */
export function escalationBody(issue: string, reason?: EscalationReason): string {
  const integrate =
    reason !== undefined && failureReason(reason)
      ? ' Continuing starts the integrate round for the failure that was escalated.'
      : '';
  return `The Backstube stopped working on ${issue} and needs a decision. Choose continue or hold; to stop for good, move ${issue} to cancelled.${integrate}`;
}

/** Optionen der Eskalation (`backstube.md §2.7.4`); `continue` ist der Vorschlag. */
export function escalationOptions(issue: string, reason?: EscalationReason): DecisionOption[] {
  const integrate =
    reason !== undefined && failureReason(reason)
      ? ' It starts with the integrate round for the escalated failure.'
      : '';
  return [
    {
      key: 'continue',
      title: 'Continue with reset counters',
      consequence: `The Backstube resumes ${issue} in its slot and worktree.${integrate}`,
    },
    {
      key: 'hold',
      title: 'Put it on hold',
      consequence: `${issue} goes on_hold with reset counters; resume it to continue later.`,
    },
  ];
}

/** Grund für `on_hold`: Der Mensch hat die Eskalation mit `hold` beantwortet (`backstube.md §2.7.4`). */
export function escalationHeldText(decision: string): string {
  return `On hold: decision ${decision} answered the escalation with hold. The counters are reset; resume this issue to continue.`;
}

/** Kommentar am Arbeits-Issue: Grund, Zähler bzw. Runde, Fingerprint und Anhänge der Eskalation. */
export function escalationComment(e: EscalationText): string {
  if (e.reason === 'attempts') {
    return `Escalated: the phase of ${e.issue} failed ${e.count} times (limit: ${e.limit} attempts).`;
  }
  if (e.reason === 'review_rounds') {
    return `Escalated: review round ${e.count} of ${e.issue} would reach the limit of ${e.limit} review rounds.`;
  }
  const what =
    e.reason === 'repeated'
      ? 'failed with the same error as the round before'
      : e.reason === 'oscillation'
        ? 'failed with an error of an earlier round, not of the round before'
        : `failed, and another round would exceed the limit of ${e.limit} integrate rounds`;
  const refs =
    e.attachments === undefined || e.attachments.length === 0
      ? ''
      : ` Attachments: ${e.attachments.join(', ')}.`;
  return `Escalated (${e.reason}): round ${e.count} of ${e.issue} ${what}; last fingerprint ${e.fingerprint ?? 'unknown'}.${refs}`;
}

/** Grund für `on_hold`: `integrate` braucht einen Worktree des Haupt-Repos (`backstube.md §2.6.4`). */
export function integrateWithoutWorktreeText(workflow: string): string {
  return `Phase 'integrate' needs a worktree of the issue's project repo; workflow '${workflow}' has none`;
}

/** Grund für `on_hold`, wenn die Merge-Phase kein Project-Repo findet. */
export function mergeWithoutRepoText(): string {
  return `Phase 'merge' needs a project repo; set the key "repos" or backstube.repo`;
}

/** Abschluss ohne Commit: Der Branch bringt nichts mit, und ein Review hat das freigegeben. */
export function mergedEmptyText(branch: string, target: string): string {
  return `Nothing to merge: the branch ${branch} has no changes against the target ${target}, and the review approved it. The issue is done without a commit.`;
}

/** Grund für `on_hold`: Der Issue-Branch bringt nichts mit, und kein Review hat das bestätigt. */
export function mergeEmptyBranchText(branch: string, target: string): string {
  return `The branch ${branch} has no changes against the target ${target}; nothing was merged.`;
}

/**
 * Commit-Titel eines Doku-Jobs (`backstube.md §2.5.5`, Schritt 2): vor dem Split »Spec und Pläne«,
 * aus `close` »Doku«. Wie jedes Commit-Subject fest und locale-unabhängig.
 */
export function docsTitle(title: string, split: boolean): string {
  return `${split ? 'Spec und Pläne' : 'Doku'}: ${title}`;
}

/**
 * Grund für `on_hold`, wenn das Manifest nach dem Veröffentlichen des Doku-Jobs nicht mehr gilt:
 * Spec und Pläne stehen im Ziel, Sub-Issues legt die Backstube keine an.
 */
export function docsManifestInvalidText(sha: string | undefined, reason: string): string {
  const merged = sha === undefined ? 'The docs job had nothing to merge' : `Docs merged as ${sha}`;
  return `${merged}, but the split was not written: ${reason}. Fix split.json (remove it and attach a valid one), then resume the issue.`;
}

/**
 * Kommentar, wenn ein Doku-Job offene Sub-Issues vorfindet: Das Issue wartet auf `close` und wird
 * abgeschlossen, sobald sie erledigt sind (`backstube.md §2.5.5`, Punkt 5).
 */
export function docsOpenPartsText(parts: readonly string[]): string {
  return `The issue waits on its open sub-issues ${parts.join(', ')}; it is closed once they are done.`;
}

/**
 * Grund für `on_hold`, wenn ein Doku-Job weder `split.json` noch Sub-Issues vorfindet: kein Split
 * und kein Abschluss nach `close`, und das Issue geht nicht stillschweigend auf `done`
 * (`backstube.md §2.5.5`, Schritt 3). Angehalten ist es aus dem Wartezustand nach dem Split; ein
 * bloßes Fortsetzen lässt es dort ohne Teile warten, der Text nennt die Schritte, die weiterführen.
 * Die Phase liegt vor `review` und `merge`: Auf `merge` würde Regel 3.1 einen Merge-Job auf dem
 * schon abgeräumten Branch einstellen.
 */
export function docsWithoutPartsText(sha: string | undefined): string {
  const merged = sha === undefined ? 'The docs job had nothing to merge' : `Docs merged as ${sha}`;
  return `${merged}, but the issue has neither split.json nor sub-issues, so it was neither split nor closed. To go on, add sub-issues and resume this issue to have it closed once they are done, set backstube.phase to a phase before review and merge, such as plan or build, and resume this issue, or close it by hand.`;
}

/**
 * Grund für `on_hold`, wenn das Review in der Doku-Merge-Schleife Änderungen verlangt und das Issue
 * so auf eine Phase vor dem Review fiele (`backstube.md §2.5.5`, Schritt 2): Die Doku des Splits
 * bzw. des Abschlusses geht nicht in einen Build, der Mensch entscheidet. Ein bloßes Fortsetzen
 * hält erneut an, solange die Phase so steht; der Text sagt das.
 */
export function docsChangesText(phase: string): string {
  return `The review rejected the docs merge of this split or close (phase '${phase}' after changes). The docs merge does not go back to a build. Fix the docs in the branch, then set backstube.phase to review and resume this issue; or cancel the issue. Resuming it as it is holds it again.`;
}

/** Grund für `on_hold`: ohne Remote ist der Ziel-Branch im Clone ausgecheckt (`backstube.md §2.6.3`). */
export function mergeCheckedOutText(target: string, path: string): string {
  return `Auto-merge refused: the project repo has no remote and the target ${target} is checked out in ${path}. Check out another branch there, then resume the issue.`;
}

/** Grund für `on_hold` nach `limits.push_retries` abgelehnten Veröffentlichungen (`backstube.md §2.6.3`). */
export function mergePushRejectedText(target: string, attempts: number): string {
  return `Publishing to ${target} was rejected ${attempts} times in a row (limits.push_retries); nothing was merged. Resume the issue to queue it again.`;
}

/**
 * Grund für `on_hold`, wenn der Remote den Push verweigert (Hook, Branch-Protection, fehlende
 * Rechte; `backstube.md §2.6.3`, Schritt 4): Eine Wiederholung behebt das nicht.
 */
export function mergePushDeniedText(target: string, line: string): string {
  return `Publishing to ${target} was refused by the remote (${line}); nothing was merged, and retrying does not help. If branch protection forbids pushes to ${target}, merging through a pull request (merge.via: github-pr) is a later extension (backstube.md §4.2). Fix the cause, then resume the issue.`;
}

/**
 * Grund für `on_hold` nach `limits.attempts` unerwarteten Fehlern eines Merge-Jobs in Folge
 * (`backstube.md §2.6.3`); `line` ist die erste Zeile des letzten Fehlers.
 */
export function mergeErrorText(count: number, line: string): string {
  return `The merge job failed ${count} times in a row (limits.attempts) with an unexpected error: ${line}. Nothing was merged. Fix the cause, then resume the issue to queue it again.`;
}

/**
 * Grund für `on_hold`, wenn der Merge des Ziel-Branches in den Issue-Branch Dateien im Worktree
 * überschriebe (`backstube.md §2.6.4`, Punkt 1).
 */
export function integrateOverwrittenText(branch: string, target: string, files: string[]): string {
  return `Merging ${target} into ${branch} would overwrite files in its worktree: ${files.join(', ')}. Nothing was merged. Commit, move or remove them, then resume the issue.`;
}

/**
 * Grund für `on_hold` nach `limits.attempts` unerwarteten Fehlern beim Vorbereiten einer
 * `integrate`-Runde in Folge (`backstube.md §2.6.4`); `line` ist die erste Zeile des letzten Fehlers.
 */
export function integrateErrorText(count: number, line: string): string {
  return `Preparing the integrate round failed ${count} times in a row (limits.attempts): ${line}. Fix the cause, then resume the issue.`;
}

/** Erste Zeile eines unerwarteten Fehlers beim Merge des Ziel-Branches in den Issue-Branch. */
export function targetMergeFailedText(branch: string, ref: string, reason: string): string {
  return `Merging ${ref} into ${branch} failed: ${reason}`;
}

/** Erste Zeile eines Pushes der Merge-Queue, den das Remote weder annimmt noch ablehnt. */
export function publishFailedText(remote: string, target: string, line: string): string {
  return `Publishing to ${remote}/${target} failed: ${line}`;
}

/** Erste Zeile eines `update-ref` der Merge-Queue ohne Remote, das nicht am CAS scheitert. */
export function updateRefFailedText(target: string, line: string): string {
  return `Updating ${target} failed: ${line}`;
}

/** Erste Zeile eines Git-Aufrufs, der mit unerwartetem Exit-Code endet (`command`: etwa `git merge`). */
export function gitFailedText(command: string, exitCode: number, line: string): string {
  return line === ''
    ? `${command} failed (exit ${exitCode})`
    : `${command} failed (exit ${exitCode}): ${line}`;
}

/** Erste Zeile eines Git-Aufrufs, dessen Arbeitsverzeichnis fehlt. */
export function gitCwdMissingText(command: string, cwd: string): string {
  return `${command}: working directory not found: ${cwd}`;
}

/** Erste Zeile eines Git-Aufrufs, der nicht starten konnte (`cause`: Meldung des Betriebssystems). */
export function gitNotStartedText(command: string, cause: string): string {
  return `${command} could not be started: ${firstLineOf(cause)}`;
}

const firstLineOf = (text: string): string => text.split('\n').find((l) => l.trim() !== '') ?? text;

/** Erste Zeile eines Git-Aufrufs, den seine Frist abbrach. */
export function gitTimedOutText(command: string, timeoutMs: number): string {
  return `${command}: timed out after ${timeoutMs} ms`;
}

/** Erste Zeile eines Git-Aufrufs, den ein Signal beendete. */
export function gitKilledText(command: string, signal: string): string {
  return `${command} terminated by signal (${signal})`;
}

/** Erste Zeile, wenn ein Git-Befehl ohne Konfliktdateien scheitert (`command`: etwa `git merge`). */
export function noConflictPathsText(command: string): string {
  return `${command} failed without conflicted files`;
}

/**
 * Grund für `on_hold` nach `limits.attempts` unerwarteten Fehlern in Folge beim Merge des
 * Ziel-Branches vor einer Phase mit `fresh_base` (`backstube.md §2.6.1`); `line` ist die erste
 * Zeile des letzten Fehlers.
 */
export function approvalCommitErrorText(path: string, count: number, line: string): string {
  return `Committing the approved status of ${path} failed ${count} times in a row (limits.attempts): ${line}. Fix the cause (a commit hook, for example), then resume the issue.`;
}

export function freshBaseErrorText(phase: string, count: number, line: string): string {
  return `Merging the target branch before phase '${phase}' failed ${count} times in a row (limits.attempts): ${line}. Fix the cause, then resume the issue.`;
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

/**
 * Kommentar des Reopen-Batches nach einem veröffentlichten Revert. `verify` fehlt, wenn die
 * Wiederaufnahme den Revert schon veröffentlicht fand.
 */
export function revertedComment(m: { sha: string; target: string; verify?: number }): string {
  const verify =
    m.verify === undefined
      ? 'found after a restart; it was published only after a green verify'
      : `verify passed (${m.verify} ${m.verify === 1 ? 'command' : 'commands'})`;
  return `Reverted on ${m.target} as ${m.sha} (backe loop revert); ${verify}. The issue is reopened and on hold; resume it with backe issue resume.`;
}

/**
 * Kommentar, wenn ein Revert-Job nicht veröffentlicht: Das Issue bleibt `done`, denn sein Code
 * steht weiter im Ziel (`backstube.md §2.6.5`, »Rückgängig«).
 */
export function revertFailedText(m: { sha: string; target?: string; reason: string }): string {
  const on = m.target === undefined ? '' : ` on ${m.target}`;
  return `Reverting ${m.sha}${on} failed: ${m.reason}. Nothing was reverted; the issue stays done. Run backe loop revert again once the cause is fixed.`;
}

/** Gründe für `revertFailedText`. */
export function revertConflictReason(files: string[]): string {
  return `conflict in ${files.join(', ')}`;
}

export function revertVerifyReason(log: string): string {
  return `verify failed (log attached as ${log})`;
}

export function revertEmptyReason(): string {
  return 'the target no longer contains its changes';
}

export function revertCheckedOutReason(target: string, path: string): string {
  return `the project repo has no remote and the target ${target} is checked out in ${path}`;
}

export function revertPushRejectedReason(attempts: number): string {
  return `publishing was rejected ${attempts} times in a row (limits.push_retries)`;
}

export function revertPushDeniedReason(line: string): string {
  return `the remote refused the push (${line})`;
}

export function revertErrorReason(count: number, line: string): string {
  return `it failed ${count} times in a row (limits.attempts) with an unexpected error: ${line}`;
}

export function revertReopenedReason(state: string): string {
  return `the issue is no longer done (now ${state}); it was reopened before the revert ran`;
}

export function revertUnrevertableReason(detail: string): string {
  return `the commit cannot be reverted as a single change (${detail}); only squash merges are revertable`;
}

/** Ein Teil eines aufgeteilten Issues für `closeComment`; `sha` ist der Merge-Commit aus `repos`. */
export type ClosePart = { id: string; title: string; repo?: string; sha?: string };

/**
 * Kommentar am aufgeteilten Issue, wenn alle Teile erledigt sind (`backstube.md §2.5.5`, Punkt 5):
 * je Teil ID, Titel und Merge-Commit (`repos`-Eintrag `<repo>@<sha>`), sonst der Hinweis, dass keiner
 * eingetragen ist.
 */
export function closeComment(parts: readonly ClosePart[]): string {
  const lines = parts.map((p) => {
    const commit =
      p.sha === undefined ? 'no merge commit recorded' : `merge commit ${p.repo ?? ''}@${p.sha}`;
    return `- ${p.id} ${p.title}: ${commit}`;
  });
  return `All parts are done; closing the issue.\n${lines.join('\n')}`;
}

/**
 * Hold-Grund, wenn ein Teil `cancelled` oder `rejected` ist: Der Mensch entscheidet (§2.5.5). Ein
 * bloßes Fortsetzen hielte erneut an, solange der Teil so steht; der Text nennt die echten Auswege.
 */
export function closePartStoppedText(part: string, state: string): string {
  return `Part ${part} is ${state}; the issue is not closed silently. Reopen ${part} and resume this issue to let the Backstube close it once the part is done, or close this issue by hand.`;
}

/** Ein Teil eines Split-Manifests für `splitComment`. */
export type SplitCommentPart = { key: string; title: string; plan?: string; depends_on: string[] };

/** Kommentar am aufgeteilten Issue mit der Liste der Teile (`backstube.md §2.5.5`, Schritt 3). */
export function splitComment(parts: readonly SplitCommentPart[]): string {
  const lines = parts.map((p) => {
    const plan = p.plan === undefined ? '' : ` (${p.plan})`;
    const deps = p.depends_on.length === 0 ? '' : `; depends on ${p.depends_on.join(', ')}`;
    return `- ${p.key} ${p.title}${plan}${deps}`;
  });
  return `Split into ${parts.length} parts:\n${lines.join('\n')}`;
}

/** Kommentar, wenn das Manifest ungültig ist (`backstube.md §2.5.5`): Grund und Folge. */
export function splitInvalidText(reason: string, phase: string): string {
  return `The split manifest split.json is invalid: ${reason}. It was removed, and phase '${phase}' counts as failed.`;
}

/** Grund für `splitInvalidText`: Pläne des Manifests, die im Issue-Branch fehlen. */
export function splitMissingPlansReason(branch: string, missing: readonly string[]): string {
  return `${missing.length === 1 ? 'the plan' : 'the plans'} ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not in branch ${branch}`;
}

/** Kommentar bei einem Manifest mit genau einem Teil: kein Split, die Arbeit geht im Issue weiter. */
export function splitSinglePartText(plan?: string): string {
  const rest = plan === undefined ? '' : ` with the plan ${plan} in backstube.plan`;
  return `The split manifest has a single part, so nothing is split; work continues in this issue${rest}.`;
}

/** Titel der Freigabe »Plansatz freigeben?« (`backstube.md §2.5.5`, Schritt 1). */
export function splitApprovalTitle(issue: string): string {
  return `Split ${issue} into sub-issues?`;
}

/** Ein Teil der Freigabe: Titel, Abhängigkeiten und ein Satz Inhalt. */
export type SplitApprovalPart = {
  key: string;
  title: string;
  depends_on: readonly string[];
  summary: string;
};

/** Body der Freigabe im Format der Entscheidungsvorlage (`backe.md §2.25`). */
export function splitApprovalBody(a: {
  issue: string;
  source: 'plans' | 'intake';
  parts: readonly SplitApprovalPart[];
}): string {
  const what = a.source === 'plans' ? 'plan set' : 'intake split';
  const lines = a.parts.map((p) => {
    const deps = p.depends_on.length === 0 ? '' : ` (depends on ${p.depends_on.join(', ')})`;
    return `- ${p.key} ${p.title}${deps}: ${p.summary}`;
  });
  return [
    `Question: Split ${a.issue} into ${a.parts.length} sub-issues as proposed by its ${what}?`,
    `Parts:\n${lines.join('\n')}`,
    [
      'Options:',
      '- approve: create the sub-issues as listed; the approval covers the whole set.',
      `- revise: send it back; give your hint as the reason of the answer, and ${a.issue} returns to the phase that wrote the manifest.`,
      `- cancel: split nothing; ${a.issue} goes on_hold until you resume it.`,
    ].join('\n'),
    'Answer: backe issue decide with approve, revise or cancel; a hint goes into --reason.',
  ].join('\n\n');
}

/** Optionen der Split-Freigabe (`backstube.md §2.5.5`); `approve` ist der Vorschlag. */
export function splitApprovalOptions(issue: string): DecisionOption[] {
  return [
    {
      key: 'approve',
      title: 'Create the sub-issues',
      consequence:
        'The Backstube creates the sub-issues as listed; the approval covers the whole set.',
    },
    {
      key: 'revise',
      title: 'Send it back',
      consequence: `Give your hint as the reason of the answer; ${issue} returns to the phase that wrote the manifest.`,
    },
    {
      key: 'cancel',
      title: 'Split nothing',
      consequence: `${issue} goes on_hold until you resume it.`,
    },
  ];
}

/** Kommentar bei `revise`: zurück auf die teilende Phase, der Hinweis steht an der Entscheidung. */
export function splitRevisedText(decision: string, phase: string): string {
  return `The split was sent back for revision by decision ${decision}; its hint is there. split.json was removed, and phase '${phase}' runs again.`;
}

/** Kommentar am Issue, wenn die Freigabe abgelehnt wurde (`backstube.md §2.5.5`). */
export function splitHeldText(issue: string, decision: string): string {
  return `Split of ${issue} not approved by decision ${decision}; the issue is on_hold and nothing was split. Resuming it asks again.`;
}

/** Dauer in ganzen Minuten, ab einer Stunde mit Stunden: `2 h 14 min`, `0 min`. */
export function durationText(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  const h = Math.floor(minutes / 60);
  return h === 0 ? `${minutes} min` : `${h} h ${minutes % 60} min`;
}

export const ORDER_KIND_EN = { sprint: 'Sprint', issue: 'Issue', project: 'Project' } as const;

/**
 * Bericht zum Ende eines Auftrags (`backstube.md §2.3.3`): Kommentar am Issue eines Issue-Auftrags
 * und englische Meldung `done`.
 */
export function orderReportComment(r: OrderReport): string {
  const lines = [`${ORDER_KIND_EN[r.kind]} ${r.ref} is done after ${durationText(r.duration_s)}.`];
  for (const { repo, issues } of r.repos) {
    for (const i of issues) {
      lines.push(`- ${i.issue} ${i.title}: merge commit ${repo}@${i.commit.slice(0, 7)}`);
    }
  }
  for (const i of r.without_commit) lines.push(`- ${i.issue} ${i.title}: no merge commit`);
  for (const i of r.dropped) lines.push(`- ${i.issue} ${i.title}: ${i.state}`);
  const triaged = r.triaged > 0 ? `, ${r.triaged} of them decided by the triage` : '';
  lines.push(`Questions: ${r.questions}${triaged}; decided upfront: ${r.predecided}.`);
  if (r.sprint_closed) lines.push('The sprint is closed.');
  return lines.join('\n');
}

/**
 * Kommentar an einer Frage, die die Backstube nach `attempts` Fehlversuchen der Triage unverändert
 * an den Menschen gibt (`backstube.md §2.10.3`, §2.9.3 Punkt 2.13).
 */
export function triageFallbackComment(attempts: number): string {
  return `The triage did not settle this question in ${attempts} attempts, so it goes to the human unchanged. Answer it as a decision.`;
}

/**
 * Kommentar, mit dem eine Frage an den Menschen geht, die keine Triage nimmt: die Triage ist aus,
 * hat eine andere Identität, oder jemand hat die Frage übernommen (`backstube.md §2.10.3`).
 */
export function triageGoneComment(assignee: string | undefined): string {
  const at = assignee === undefined ? 'without an assignee' : `at ${assignee}`;
  return `No triage takes this question ${at} (the triage is off or has another identity), so it goes to the human unchanged. Answer it as a decision.`;
}

/** Begründung, mit der eine Frage auf `cancelled` geht, weil ihr Arbeits-Issue erledigt ist. */
export function questionMootText(issue: string): string {
  return `${issue} is settled, so this question no longer blocks anything.`;
}

/**
 * Absatz im Body einer Entscheidung nach einem Veto, deren Arbeits-Issue schon erledigt ist
 * (`backstube.md §2.10.3`, »Nacharbeit nach Veto«).
 */
export function vetoFollowUpText(issue: string): string {
  return `Follow-up after veto: ${issue} is already settled, so the answer to this decision changes nothing there. Follow-up work needs an issue of its own.`;
}

/** Begründung des Wechsels nach `todo` bei `backe loop doctor --reset` (`backstube.md §2.15`). */
export const RESET_REASON =
  'Reset by backe loop doctor: the Backstube hands this issue back; branch and worktree stay unless discarded.';

/** Begründung, mit der eine Entscheidung auf `cancelled` geht, weil ihr Arbeits-Issue zurückgesetzt wird. */
export function resetMootText(issue: string): string {
  return `${issue} was reset by backe loop doctor, so this decision no longer blocks anything.`;
}
