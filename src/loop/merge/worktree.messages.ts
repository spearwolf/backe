import { catalog } from '../../i18n/catalog.ts';

export const m = catalog({
  en: {
    createFailed: (path: string, detail: string) =>
      `cannot create the merge worktree ${path}: ${detail}`,
  },
  de: {
    createFailed: (path: string, detail: string) =>
      `Merge-Worktree ${path} lässt sich nicht anlegen: ${detail}`,
  },
});
