import { catalog } from '../i18n/catalog.ts';
import { holdText } from './backlog-texts.ts';
import type { HoldReason } from './workflows.ts';

/** Ein Hindernis (`backstube.md §2.3.1`) auf Deutsch; Englisch ist der Backlog-Text `holdText`. */
function holdDe(r: HoldReason): string {
  const d = r.detail;
  switch (r.code) {
    case 'unknown_workflow':
      return `Unbekannter Workflow »${d.workflow}«; bekannt: ${d.known}`;
    case 'unknown_choice':
      return `Unbekannter Wert »${d.value}« für die Prozessfrage »${d.choice}« in backstube.choices; bekannt: ${d.known}`;
    case 'unknown_harness':
      return `Unbekannter Harness »${d.harness}«; er steht nicht unter harnesses`;
    case 'repo_missing':
      return 'Der Workflow braucht ein Project-Repo; den Schlüssel "repos" oder backstube.repo setzen oder backe loop start in seinem Clone ausführen';
    case 'repo_not_local':
      return `Project-Repo »${d.repo}« hat auf diesem Host keinen lokalen Pfad; ${d.url === undefined ? '' : 'backe repo scan <verzeichnis> oder '}backe repo add <pfad> --name ${d.repo}`;
    case 'verify_missing':
      return `Project-Repo »${d.repo}« hat keine verify-Kommandos; die Merge-Phase braucht sie`;
    case 'target_missing':
      return `Project-Repo »${d.repo}« hat keinen default_ref; ein Worktree zweigt vom Zielbranch ab`;
    case 'target_sprint':
      return 'backstube.target »sprint« gibt es noch nicht (backstube.md §2.6.1); entfernen oder auf »default« setzen';
    case 'worktree_failed':
      return `Der Worktree für Project-Repo »${d.repo}« ließ sich nicht anlegen: ${d.message}`;
    case 'dir_outside':
      return `backstube.dir »${d.dir}« führt aus Project-Repo »${d.repo}« hinaus; einen Pfad darin angeben`;
    case 'dir_missing':
      return `backstube.dir »${d.dir}« gibt es in Project-Repo »${d.repo}« nicht`;
    case 'local_file_outside':
      return `Der Eintrag »${d.file}« in local_files von Project-Repo »${d.repo}« führt aus dem Worktree hinaus`;
    case 'prepare_failed':
      return `Das Vorbereiten des Arbeitsverzeichnisses ist ${d.attempts}-mal in Folge gescheitert; letzter Fehler: ${d.message}`;
    case 'proposal_not_specified':
      return `Proposal »${d.path}« hat im Zielbranch den Status »${d.status}«; vor dem ersten Start fragt die Backstube dich nach der Freigabe`;
    case 'proposal_declined':
      return `Proposal »${d.path}« ist nicht freigegeben (${d.decision}). Zum erneuten Fragen das Issue fortsetzen.`;
    case 'proposal_built':
      return `Proposal »${d.path}« ist schon gebaut; für eine Erweiterung erst das Soll ergänzen, dann das Issue fortsetzen`;
    case 'proposal_rejected':
      return `Proposal »${d.path}« ist verworfen; es lässt sich nicht umsetzen`;
    case 'proposal_missing':
      return `Proposal »${d.path}« gibt es im Zielbranch nicht; backstube.proposal prüfen`;
    case 'proposal_unreadable':
      return `Der Status im Kopf von Proposal »${d.path}« ist nicht lesbar; die Status-Zeile korrigieren`;
  }
}

export const m = catalog({
  en: {
    worktreeWithoutMerge: (name: string) =>
      `Workflow '${name}' uses cwd 'worktree' but has no 'merge' phase`,
    duplicatePhase: (name: string, phase: string) =>
      `Workflow '${name}' has the phase '${phase}' more than once`,
    reservedPhase: (name: string, phase: string) =>
      `Workflow '${name}' uses the reserved phase name '${phase}'`,
    choiceDefaultUnknown: (name: string, choice: string, value: string) =>
      `Workflow '${name}': the default '${value}' of choice '${choice}' is not among its values`,
    skillsFromUnknown: (name: string, phase: string, choice: string) =>
      `Workflow '${name}': phase '${phase}' takes skills from the undeclared choice '${choice}'`,
    hold: (r: HoldReason) => holdText(r),
  },
  de: {
    worktreeWithoutMerge: (name: string) =>
      `Workflow »${name}« nutzt cwd »worktree«, hat aber keine Phase »merge«`,
    duplicatePhase: (name: string, phase: string) =>
      `Workflow »${name}« enthält die Phase »${phase}« mehrfach`,
    reservedPhase: (name: string, phase: string) =>
      `Workflow »${name}« verwendet den reservierten Phasennamen »${phase}«`,
    choiceDefaultUnknown: (name: string, choice: string, value: string) =>
      `Workflow »${name}«: der Default »${value}« der Prozessfrage »${choice}« steht nicht unter ihren Werten`,
    skillsFromUnknown: (name: string, phase: string, choice: string) =>
      `Workflow »${name}«: Phase »${phase}« nimmt Skills aus der nicht deklarierten Prozessfrage »${choice}«`,
    hold: (r: HoldReason) => holdDe(r),
  },
});

/** Ein Hindernis in der Sprache der CLI, für die Vorschau von `backe loop start`. */
export const previewHold = (r: HoldReason): string => m.hold(r);
