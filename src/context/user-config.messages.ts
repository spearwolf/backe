import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    editNotApplied: (file: string) => `Edit to ${file} could not be applied; file unchanged`,
  },
  de: {
    editNotApplied: (file: string) =>
      `Edit an ${file} konnte nicht angewendet werden; Datei unverändert`,
  },
});
