import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    copyFailed: (file: string, reason: string) =>
      `Could not copy the local file ${file} into the worktree: ${reason}`,
  },
  de: {
    copyFailed: (file: string, reason: string) =>
      `Die lokale Datei ${file} ließ sich nicht in den Worktree kopieren: ${reason}`,
  },
});
