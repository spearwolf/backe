import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    bindingsUnreadable: (reason: string) =>
      `backe ui: user config unreadable, keeping the shown project repo paths: ${reason}`,
  },
  de: {
    bindingsUnreadable: (reason: string) =>
      `backe ui: User-Config nicht lesbar, die gezeigten Project-Repo-Pfade bleiben stehen: ${reason}`,
  },
});
