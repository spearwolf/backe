import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    notABacklogRepo: (path: string, file: string) =>
      `${path} is not a backlog repository: ${file} is missing`,
    notRepoRoot: (path: string) => `${path} is not the root of a git working directory`,
    linkedWorktree: (path: string) => `${path} is a linked worktree and cannot be moved`,
    targetExists: (target: string) => `${target} already exists`,
    targetExistsHint: (target: string) => `Check ${target} and remove it`,
    writeLockHeld: (path: string) => `${path} is being written to right now (write lock held)`,
    operationRunning: (path: string, op: string) => `${path} has a ${op} in progress`,
    copyDiffers: (from: string, to: string) =>
      `The copy ${to} differs from ${from}; the copy was removed, the source stays`,
  },
  de: {
    notABacklogRepo: (path: string, file: string) => `${path} ist kein Backlog-Repo: ${file} fehlt`,
    notRepoRoot: (path: string) => `${path} ist nicht die Wurzel eines Git-Arbeitsverzeichnisses`,
    linkedWorktree: (path: string) =>
      `${path} ist ein verlinkter Worktree und lässt sich nicht verschieben`,
    targetExists: (target: string) => `${target} existiert bereits`,
    targetExistsHint: (target: string) => `${target} prüfen und entfernen`,
    writeLockHeld: (path: string) => `In ${path} wird gerade geschrieben (Write-Lock gehalten)`,
    operationRunning: (path: string, op: string) => `In ${path} läuft ein ${op}`,
    copyDiffers: (from: string, to: string) =>
      `Die Kopie ${to} weicht von ${from} ab; die Kopie wurde entfernt, die Quelle bleibt`,
  },
});
