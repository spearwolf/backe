import { catalog } from '../../i18n/catalog.ts';

/** `n` mit Einzahl oder Mehrzahl; ohne `many` hängt die Mehrzahl ein `s` an. */
const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

export const m = catalog({
  en: {
    description: 'Run and inspect the Backstube',
    startDescription:
      'Place an order (sprint, issue or project) and run the Backstube until it is done',
    stopDescription: 'Withdraw an order; running phases and merge jobs end normally',
    runDescription: 'Run the Backstube for all orders; never ends by itself',
    initDescription: 'Set up the Backstube without placing an order',
    doctorDescription:
      'Check the setup and the state of the Backstube; hand issues back with --reset or --clear',
    doctorFixOption:
      'Re-create missing or broken merge worktrees, install missing skills, replace outdated ones after confirmation (needs a terminal); close runs, merge jobs and a shift that cannot run without an instance',
    doctorResetOption:
      'Hand the open issues of this issue (with its sub-issues) or sprint back: todo, no role as assignee, no run state',
    doctorClearOption: 'Withdraw all orders and hand back every issue the Backstube holds',
    doctorDiscardOption:
      'With --reset or --clear: also delete branch, worktree and scratch directory of these issues',
    doctorYesOption: 'With --reset or --clear: do not ask before writing',
    doctorResetWithFix: '--reset and --clear cannot be combined with --fix',
    doctorResetOnly: (flag: string) => `${flag} only applies together with --reset or --clear`,
    resetOrders: (ids: string) => `Withdraw orders: ${ids}`,
    resetCancels: (ids: string) => `cancels ${ids}`,
    resetResidue: (r: { runs: number; jobs: number; failures: number }) =>
      `state.db: ${count(r.runs, 'run')}, ${count(r.jobs, 'merge job')}, ${count(r.failures, 'round')}`,
    resetLoose: (runs: number, jobs: number) =>
      `Also closes ${count(runs, 'other open run')} and drops ${count(jobs, 'other open merge job')}`,
    resetKeep: 'Branch and worktree stay; the next order builds on the branch',
    resetDiscard: 'Branch, worktree and scratch directory of these issues are deleted (--discard)',
    resetConfirm: 'Reset?',
    resetDone: (issues: number, orders: number) =>
      `Reset ${count(issues, 'issue')}, withdrew ${count(orders, 'order')}`,
    resetBranch: (repo: string, branch: string, sha: string) =>
      `Deleted ${branch} in ${repo}; restore it with git branch ${branch} ${sha}`,
    resetAborted: 'Nothing changed',
    resetNothing: 'Nothing to reset',
    targetArg: 'Sprint or issue; without it the sprint of the context',
    projectFlags: '-p, --project <path>',
    projectOption: 'Order the issues of this project',
    sprintOption: 'The target is this sprint',
    issueOption: 'The target is this issue',
    levelOption: 'Leaf issues or top-level issues, like backe next (leaf|top)',
    workflowOption: 'Default workflow of this order',
    targetOption: 'Merge target of this order (default|sprint)',
    noCloseOption: 'Do not close finished issues',
    dryRunOption: 'Only show the preview',
    invalidLevel: (v: string) => `Invalid level: ${v}`,
    invalidLevelHint: 'Use `--level leaf` or `--level top`',
    invalidTarget: (v: string) => `Invalid merge target: ${v}`,
    invalidTargetHint: 'Use `--target default` or `--target sprint`',
    initNoTerminal: 'Setting up needs a terminal',
    initNoTerminalHint: 'Run `backe loop init` in an interactive terminal',
    ready: 'ready',
    waiting: 'waiting',
    closing: 'closing',
    repoPaused: (repo: string) => `paused (${repo})`,
    noIssues: 'No open issues',
    onHold: (n: number) => `${n} on hold`,
    askVerify: (repo: string) => `Verify commands for ${repo}, separated by ";" (empty for none): `,
    askHarness:
      'Command of the ACP adapter (an executable and its arguments; quote arguments with spaces in \'…\' or "…"): ',
    unclosedQuote: (answer: string) => `Unclosed quote in: ${answer}`,
    unclosedQuoteHint: 'Close the quote, or drop it if the argument has no spaces',
    confirmSuffix: ' [y/N] ',
    orderPlaced: (kind: string, ref: string) => `Order placed: ${kind} ${ref}`,
    orderExists: (kind: string, ref: string) => `Order already running: ${kind} ${ref}`,
    optionsIgnored: (flags: string) => `The running order keeps its own options; ignored: ${flags}`,
    handedTo: (host: string, pid: number) => `Handed to the running instance (${host}:${pid})`,
    orderStopped: (kind: string, ref: string) => `Order withdrawn: ${kind} ${ref}`,
    planDescription: 'Show what the next tick would do, without running it',
    tickDescription: 'Run exactly one tick and show the actions it executed',
    statusDescription: 'Show the state of the Backstube',
    logDescription: 'Show the journal of an issue, newest first',
    pauseDescription:
      'Pause the merge queues and the dispatch of new work (emergency brake); with --repo only those of one project repo',
    resumeDescription:
      'Lift the pause of the merge queues and the dispatch; with --repo only that of one project repo',
    queueDescription:
      'Show the merge queues: running job with base and step, waiting jobs, last merge',
    workflowsDescription:
      'Show the built-in and configured workflows with phases, skills, process choices, harness and cwd',
    workflowSource: (source: 'builtin' | 'config'): string =>
      source === 'builtin' ? 'built-in' : 'config',
    workflowChoice: 'choice',
    workflowRepo: (value: string) => `project repo ${value}`,
    queueRepoOption: 'Only the queues of this project repo',
    noQueues: 'No merge queues',
    queueStep: 'step',
    queueBase: 'base',
    lastMerge: 'last merge',
    revertDescription: 'Undo the merge of an issue through the merge queue and reopen it (on hold)',
    cascadeOption: 'Also revert the done issues that depend on it, newest merge first',
    revertQueued: (issue: string, job: number) => `Revert queued: ${issue} (job ${job})`,
    revertDependents: (issue: string, dependents: string) =>
      `Done issues depend on ${issue}: ${dependents}; nothing was queued`,
    revertCascadeHint: (issue: string) =>
      `Revert them too with \`backe loop revert ${issue} --cascade\``,
    pauseRepoOption: 'Only the merge queue and dispatch of this project repo',
    guardDescription:
      'Check a shell command against the fixed blocklist; the PreToolUse hook of worker sessions in mode auto (hook JSON on stdin, exit 2 blocks)',
    guardModeOption: 'Working directory mode of the session',
    guardRunOption: 'Run of the session, for the journal',
    notPaused: 'not paused',
    limitOption: 'Number of entries (default 50)',
    beforeOption: 'Only entries before this journal id',
    noConfig: (backlog: string) => `The Backstube is not set up for backlog ${backlog}`,
    noConfigHint: 'Set it up with `backe loop init`',
    noActions: 'Nothing to do',
    dispatchPaused: (parts: string[]) => `Dispatch paused: ${parts.join(', ')}`,
    noEvents: 'No journal entries',
    invalidBefore: (value: string) => `Invalid journal id: ${value}`,
    invalidBeforeHint: 'Pass a whole number, e.g. `--before 42`',
    instance: 'Instance',
    shift: (id: string, since: string, ended?: string) =>
      `shift: ${id}, since ${since}${ended === undefined ? '' : `, ended ${ended}`}`,
    orders: 'Orders',
    slots: 'Slots',
    runs: 'Runs',
    queues: 'Merge queues',
    pendingJobs: 'waiting',
    attention: 'Needs you',
    triaged: 'Decided by the triage',
    triageInvalid: 'invalid',
    triageFor: (issue: string) => `for ${issue}`,
    askingUntil: (time: string) => `asking until ${time}`,
    parked: 'parked',
    running: 'running',
    stopped: 'not running',
    lastTick: 'last tick',
    never: 'never',
    paused: 'paused',
    pausedVerifyBase: (target: string, sha: string) =>
      `verify fails on ${target} itself (${sha}), without the work of any issue`,
    pausedHarness: (n: number, runs: string) =>
      `${n} sessions in a row ended without completing a prompt turn (${runs})`,
    pausedLog: 'Log',
    pausedResume: 'Once fixed',
    pausedAll: 'all',
    idle: 'idle',
    open: 'open',
    done: 'done',
    attentionKind: (kind: string) =>
      ({
        escalated: 'escalated',
        stalled: 'stalled',
        decision: 'decision',
        on_hold: 'on hold',
        allowlist: 'allowlist',
      })[kind] ?? kind,
  },
  de: {
    description: 'Die Backstube betreiben und einsehen',
    startDescription:
      'Einen Auftrag (Sprint, Issue oder Projekt) erteilen und die Backstube bis zu seinem Ende laufen lassen',
    stopDescription: 'Einen Auftrag zurückziehen; laufende Phasen und Merge-Jobs enden regulär',
    runDescription: 'Die Backstube für alle Aufträge betreiben; endet nicht von selbst',
    initDescription: 'Die Backstube ohne Auftrag einrichten',
    doctorDescription:
      'Einrichtung und Zustand der Backstube prüfen; Issues mit --reset oder --clear zurückgeben',
    doctorFixOption:
      'Fehlende oder kaputte Merge-Worktrees neu anlegen, fehlende Skills installieren, veraltete nach Bestätigung ersetzen (braucht ein Terminal); Runs, Merge-Jobs und eine Schicht schließen, die ohne Instanz nicht laufen können',
    doctorResetOption:
      'Die offenen Issues dieses Issues (samt Sub-Issues) oder Sprints zurückgeben: todo, ohne Rolle als Assignee, ohne Laufzustand',
    doctorClearOption:
      'Alle Aufträge zurückziehen und jedes Issue zurückgeben, das die Backstube hält',
    doctorDiscardOption:
      'Mit --reset oder --clear: auch Branch, Worktree und Scratch-Verzeichnis dieser Issues löschen',
    doctorYesOption: 'Mit --reset oder --clear: vor dem Schreiben nicht nachfragen',
    doctorResetWithFix: '--reset und --clear lassen sich nicht mit --fix verbinden',
    doctorResetOnly: (flag: string) => `${flag} gilt nur zusammen mit --reset oder --clear`,
    resetOrders: (ids: string) => `Aufträge zurückziehen: ${ids}`,
    resetCancels: (ids: string) => `bricht ${ids} ab`,
    resetResidue: (r: { runs: number; jobs: number; failures: number }) =>
      `state.db: ${count(r.runs, 'Run', 'Runs')}, ${count(r.jobs, 'Merge-Job', 'Merge-Jobs')}, ${count(r.failures, 'Runde', 'Runden')}`,
    resetLoose: (runs: number, jobs: number) =>
      `Schließt außerdem ${count(runs, 'weiteren offenen Run', 'weitere offene Runs')} und verwirft ${count(jobs, 'weiteren offenen Merge-Job', 'weitere offene Merge-Jobs')}`,
    resetKeep: 'Branch und Worktree bleiben stehen; der nächste Auftrag setzt auf dem Branch auf',
    resetDiscard:
      'Branch, Worktree und Scratch-Verzeichnis dieser Issues werden gelöscht (--discard)',
    resetConfirm: 'Zurücksetzen?',
    resetDone: (issues: number, orders: number) =>
      `${count(issues, 'Issue', 'Issues')} zurückgesetzt, ${count(orders, 'Auftrag', 'Aufträge')} zurückgezogen`,
    resetBranch: (repo: string, branch: string, sha: string) =>
      `${branch} in ${repo} gelöscht; wiederherstellen mit git branch ${branch} ${sha}`,
    resetAborted: 'Nichts geändert',
    resetNothing: 'Nichts zurückzusetzen',
    targetArg: 'Sprint oder Issue; ohne Angabe der Sprint des Kontexts',
    projectFlags: '-p, --project <pfad>',
    projectOption: 'Die Issues dieses Projekts beauftragen',
    sprintOption: 'Das Ziel ist dieser Sprint',
    issueOption: 'Das Ziel ist dieses Issue',
    levelOption: 'Blatt- oder oberste Issues, wie bei backe next (leaf|top)',
    workflowOption: 'Default-Workflow dieses Auftrags',
    targetOption: 'Merge-Ziel dieses Auftrags (default|sprint)',
    noCloseOption: 'Fertige Issues nicht schließen',
    dryRunOption: 'Nur die Vorschau zeigen',
    invalidLevel: (v: string) => `Ungültige Ebene: ${v}`,
    invalidLevelHint: 'Mit `--level leaf` oder `--level top`',
    invalidTarget: (v: string) => `Ungültiges Merge-Ziel: ${v}`,
    invalidTargetHint: 'Mit `--target default` oder `--target sprint`',
    initNoTerminal: 'Die Einrichtung braucht ein Terminal',
    initNoTerminalHint: '`backe loop init` in einem interaktiven Terminal ausführen',
    ready: 'bereit',
    waiting: 'wartet',
    closing: 'schließt ab',
    repoPaused: (repo: string) => `pausiert (${repo})`,
    noIssues: 'Keine offenen Issues',
    onHold: (n: number) => `${n} zurückgestellt`,
    askVerify: (repo: string) =>
      `Verify-Kommandos für ${repo}, getrennt durch ";" (leer für keine): `,
    askHarness:
      'Kommando des ACP-Adapters (Programm samt Argumenten; Argumente mit Leerzeichen in \'…\' oder "…" setzen): ',
    unclosedQuote: (answer: string) => `Nicht geschlossenes Anführungszeichen in: ${answer}`,
    unclosedQuoteHint:
      'Das Anführungszeichen schließen oder weglassen, wenn das Argument keine Leerzeichen hat',
    confirmSuffix: ' [j/N] ',
    orderPlaced: (kind: string, ref: string) => `Auftrag erteilt: ${kind} ${ref}`,
    orderExists: (kind: string, ref: string) => `Auftrag läuft schon: ${kind} ${ref}`,
    optionsIgnored: (flags: string) =>
      `Der laufende Auftrag behält seine Optionen; ignoriert: ${flags}`,
    handedTo: (host: string, pid: number) => `An die laufende Instanz übergeben (${host}:${pid})`,
    orderStopped: (kind: string, ref: string) => `Auftrag zurückgezogen: ${kind} ${ref}`,
    planDescription: 'Zeigen, was der nächste Tick täte, ohne ihn auszuführen',
    tickDescription: 'Genau einen Tick ausführen und seine Aktionen zeigen',
    statusDescription: 'Den Zustand der Backstube zeigen',
    logDescription: 'Das Journal eines Issues zeigen, neueste zuerst',
    pauseDescription:
      'Die Merge-Queues und den Dispatch neuer Arbeit pausieren (Notbremse); mit --repo nur die eines Project-Repos',
    resumeDescription:
      'Die Pause der Merge-Queues und des Dispatch aufheben; mit --repo nur die eines Project-Repos',
    queueDescription:
      'Die Merge-Queues zeigen: laufender Job mit Basis und Schritt, wartende Jobs, letzter Merge',
    workflowsDescription:
      'Die eingebauten und konfigurierten Workflows zeigen: Phasen, Skills, Prozessfragen, Harness und cwd',
    workflowSource: (source: 'builtin' | 'config') =>
      source === 'builtin' ? 'eingebaut' : 'Config',
    workflowChoice: 'Prozessfrage',
    workflowRepo: (value: string) => `Project-Repo ${value}`,
    queueRepoOption: 'Nur die Queues dieses Project-Repos',
    noQueues: 'Keine Merge-Queues',
    queueStep: 'Schritt',
    queueBase: 'Basis',
    lastMerge: 'letzter Merge',
    revertDescription:
      'Den Merge eines Issues über die Merge-Queue rückgängig machen und es wieder öffnen (on_hold)',
    cascadeOption:
      'Auch die erledigten Issues rückgängig machen, die davon abhängen, jüngster Merge zuerst',
    revertQueued: (issue: string, job: number) => `Revert eingestellt: ${issue} (Job ${job})`,
    revertDependents: (issue: string, dependents: string) =>
      `Erledigte Issues hängen an ${issue}: ${dependents}; nichts eingestellt`,
    revertCascadeHint: (issue: string) =>
      `Mit \`backe loop revert ${issue} --cascade\` auch sie rückgängig machen`,
    pauseRepoOption: 'Nur Merge-Queue und Dispatch dieses Project-Repos',
    guardDescription:
      'Ein Shell-Kommando gegen die feste Sperrliste prüfen; der PreToolUse-Hook der Worker-Sessions im Modus auto (Hook-JSON auf stdin, Exit 2 sperrt)',
    guardModeOption: 'Modus des Arbeitsverzeichnisses der Session',
    guardRunOption: 'Run der Session, für das Journal',
    notPaused: 'nicht pausiert',
    limitOption: 'Anzahl der Einträge (Default 50)',
    beforeOption: 'Nur Einträge vor dieser Journal-ID',
    noConfig: (backlog: string) =>
      `Die Backstube ist für den Backlog ${backlog} nicht eingerichtet`,
    noConfigHint: 'Mit `backe loop init` einrichten',
    noActions: 'Nichts zu tun',
    dispatchPaused: (parts: string[]) => `Dispatch pausiert: ${parts.join(', ')}`,
    noEvents: 'Keine Journal-Einträge',
    invalidBefore: (value: string) => `Ungültige Journal-ID: ${value}`,
    invalidBeforeHint: 'Eine ganze Zahl angeben, etwa `--before 42`',
    instance: 'Instanz',
    shift: (id: string, since: string, ended?: string) =>
      `Schicht: ${id}, seit ${since}${ended === undefined ? '' : `, beendet ${ended}`}`,
    orders: 'Aufträge',
    slots: 'Slots',
    runs: 'Runs',
    queues: 'Merge-Queues',
    pendingJobs: 'wartend',
    attention: 'Braucht dich',
    triaged: 'Von der Triage entschieden',
    triageInvalid: 'ungültig',
    triageFor: (issue: string) => `für ${issue}`,
    askingUntil: (time: string) => `fragt bis ${time}`,
    parked: 'geparkt',
    running: 'läuft',
    stopped: 'läuft nicht',
    lastTick: 'letzter Tick',
    never: 'nie',
    paused: 'pausiert',
    pausedVerifyBase: (target: string, sha: string) =>
      `verify scheitert auf ${target} selbst (${sha}), ohne die Arbeit eines Issues`,
    pausedHarness: (n: number, runs: string) =>
      `${n} Sessions endeten in Folge, ohne einen Prompt-Turn abzuschließen (${runs})`,
    pausedLog: 'Log',
    pausedResume: 'Nach dem Beheben',
    pausedAll: 'alles',
    idle: 'frei',
    open: 'offen',
    done: 'erledigt',
    attentionKind: (kind: string) =>
      ({
        escalated: 'eskaliert',
        stalled: 'hängt',
        decision: 'Entscheidung',
        on_hold: 'zurückgestellt',
        allowlist: 'Allowlist',
      })[kind] ?? kind,
  },
});
