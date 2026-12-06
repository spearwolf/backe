import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    bindingsUnreadable: (reason: string) =>
      `backe ui: user config unreadable, keeping the shown repo paths: ${reason}`,
  },
  de: {
    bindingsUnreadable: (reason: string) =>
      `backe ui: User-Config nicht lesbar, die gezeigten Repo-Pfade bleiben stehen: ${reason}`,
  },
});
