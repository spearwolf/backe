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
    registrationFailed: (root: string, reason: string) =>
      `The backlog was moved to ${root}, but registering it failed: ${reason}`,
    registrationFailedHint: (root: string) =>
      `Fix the cause, then run: backe backlog import ${root}`,
    removeSourceFailed: (from: string, to: string, reason: string) =>
      `The copy ${to} is complete, but removing the source ${from} failed: ${reason}`,
    removeSourceFailedHint: (from: string, to: string) =>
      `Delete ${from} by hand, then run: backe backlog import ${to}`,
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
    registrationFailed: (root: string, reason: string) =>
      `Das Backlog wurde nach ${root} verschoben, aber die Registrierung scheiterte: ${reason}`,
    registrationFailedHint: (root: string) =>
      `Ursache beheben, dann ausführen: backe backlog import ${root}`,
    removeSourceFailed: (from: string, to: string, reason: string) =>
      `Die Kopie ${to} ist vollständig, aber die Quelle ${from} ließ sich nicht löschen: ${reason}`,
    removeSourceFailedHint: (from: string, to: string) =>
      `${from} von Hand löschen, dann ausführen: backe backlog import ${to}`,
    copyDiffers: (from: string, to: string) =>
      `Die Kopie ${to} weicht von ${from} ab; die Kopie wurde entfernt, die Quelle bleibt`,
  },
});
