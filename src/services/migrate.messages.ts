import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    cloneNotMerged: (clone: string, reason: string) =>
      `The older working copy ${clone} cannot be merged into the working copy of this host: ${reason}`,
    cloneNotMergedHint: (clone: string) =>
      `Push it from there with backe --backlog ${clone} sync (or settle it there), then retry; nothing was changed`,
    hasHandEdits: 'it has uncommitted changes',
    hasConflicts: 'it has open sync conflicts',
  },
  de: {
    cloneNotMerged: (clone: string, reason: string) =>
      `Die ältere Arbeitskopie ${clone} lässt sich nicht in die Arbeitskopie dieses Hosts überführen: ${reason}`,
    cloneNotMergedHint: (clone: string) =>
      `Von dort pushen mit backe --backlog ${clone} sync (oder es dort klären), dann erneut versuchen; nichts wurde geändert`,
    hasHandEdits: 'sie hat ungesicherte Änderungen',
    hasConflicts: 'sie hat offene Sync-Konflikte',
  },
});
