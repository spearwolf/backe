import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    noConfig: (backlog: string) => `The Backstube is not set up for backlog ${backlog}`,
    noConfigHint: 'Set it up with `backe loop init`',
  },
  de: {
    noConfig: (backlog: string) =>
      `Die Backstube ist für den Backlog ${backlog} nicht eingerichtet`,
    noConfigHint: 'Mit `backe loop init` einrichten',
  },
});
