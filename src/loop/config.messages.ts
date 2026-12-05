import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    syntax: (file: string, line: number, code: string) => `${file}:${line}: ${code}`,
    editNotApplied: (file: string) => `Edit to ${file} could not be applied; file unchanged`,
    githubPr: (file: string) =>
      `${file}: merge.via "github-pr" is not available yet (backstube.md §2.6.5)`,
    githubPrHint: 'Set merge.via to "git" or remove it',
    targetSprint: (file: string) =>
      `${file}: target "sprint" is not available yet (backstube.md §2.6.1)`,
    targetSprintHint: 'Set target to "default" or remove it',
    rebaseStrategy: (file: string) =>
      `${file}: merge.strategy "rebase" is not supported by the merge queue (backstube.md §4.2)`,
    remoteControlQuestions: (file: string) =>
      `${file}: questions.via "remote-control" is not available yet (backstube.md §4.2)`,
    remoteControlQuestionsHint: 'Set questions.via to "backlog" (default) or remove it',
    rebaseStrategyHint: 'Set merge.strategy to "squash" (default) or "merge"',
    autoMode: (file: string, harness: string) =>
      `${file}: harnesses.${harness}.mode "auto" needs the blocklist hook, which is not available yet (backstube.md §3.32)`,
    autoModeHint: 'Remove mode or set it to "default"',
    unknownTriageHarness: (file: string, harness: string) =>
      `${file}: triage_harness »${harness}« is not in harnesses`,
    unknownTriageHarnessHint: (known: string) =>
      `Set triage_harness to one of: ${known}, or remove it to use harness`,
  },
  de: {
    syntax: (file: string, line: number, code: string) => `${file}:${line}: ${code}`,
    editNotApplied: (file: string) =>
      `Edit an ${file} konnte nicht angewendet werden; Datei unverändert`,
    githubPr: (file: string) =>
      `${file}: merge.via "github-pr" gibt es noch nicht (backstube.md §2.6.5)`,
    githubPrHint: 'merge.via auf "git" setzen oder weglassen',
    targetSprint: (file: string) =>
      `${file}: das Ziel "sprint" gibt es noch nicht (backstube.md §2.6.1)`,
    targetSprintHint: 'target auf "default" setzen oder weglassen',
    rebaseStrategy: (file: string) =>
      `${file}: merge.strategy "rebase" kann die Merge-Queue nicht (backstube.md §4.2)`,
    remoteControlQuestions: (file: string) =>
      `${file}: questions.via "remote-control" gibt es noch nicht (backstube.md §4.2)`,
    remoteControlQuestionsHint: 'questions.via auf "backlog" (Default) setzen oder weglassen',
    rebaseStrategyHint: 'merge.strategy auf "squash" (Default) oder "merge" setzen',
    autoMode: (file: string, harness: string) =>
      `${file}: harnesses.${harness}.mode "auto" braucht die Sperrliste als Hook, die es noch nicht gibt (backstube.md §3.32)`,
    autoModeHint: 'mode entfernen oder auf "default" setzen',
    unknownTriageHarness: (file: string, harness: string) =>
      `${file}: triage_harness »${harness}« steht nicht in harnesses`,
    unknownTriageHarnessHint: (known: string) =>
      `triage_harness auf einen von ${known} setzen oder entfernen, dann gilt harness`,
  },
});
