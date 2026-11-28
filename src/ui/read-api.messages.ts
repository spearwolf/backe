import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    searchNeedsQuery: 'Search needs a query',
    noLoopConfig: (backlog: string) => `The Backstube is not set up for backlog ${backlog}`,
    noLoopConfigHint: 'Set it up with `backe loop init`',
    invalidQueryNumber: (name: string, value: string) => `Invalid ${name}: '${value}'`,
    positiveInteger: 'Expected an integer of 1 or more',
    limitTooLarge: (max: number) => `Expected an integer from 1 to ${max}`,
  },
  de: {
    searchNeedsQuery: 'Die Suche braucht einen Suchtext',
    noLoopConfig: (backlog: string) =>
      `Die Backstube ist für den Backlog ${backlog} nicht eingerichtet`,
    noLoopConfigHint: 'Mit `backe loop init` einrichten',
    invalidQueryNumber: (name: string, value: string) => `Ungültiger Wert für ${name}: »${value}«`,
    positiveInteger: 'erwartet eine ganze Zahl ab 1',
    limitTooLarge: (max: number) => `erwartet eine ganze Zahl von 1 bis ${max}`,
  },
});
