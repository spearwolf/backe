import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    unknownShift: (id: string) => `Shift ${id} does not exist`,
  },
  de: {
    unknownShift: (id: string) => `Die Schicht ${id} existiert nicht`,
  },
});
