import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    noConfig: (path: string) => `The Backstube is not set up for this backlog: ${path} is missing`,
    noConfigHint: 'Set it up with `backe loop init`',
  },
  de: {
    noConfig: (path: string) =>
      `Die Backstube ist für diesen Backlog nicht eingerichtet: ${path} fehlt`,
    noConfigHint: 'Mit `backe loop init` einrichten',
  },
});
