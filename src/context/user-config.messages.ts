import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    legacyKey: (file: string, line: number, key: string) =>
      `${file}:${line}: ${key} is no longer supported; the working copy lives under BACKE_HOME only`,
    editNotApplied: (file: string) => `Edit to ${file} could not be applied; file unchanged`,
  },
  de: {
    legacyKey: (file: string, line: number, key: string) =>
      `${file}:${line}: ${key} wird nicht mehr unterstützt; die Arbeitskopie liegt nur unter BACKE_HOME`,
    editNotApplied: (file: string) =>
      `Edit an ${file} konnte nicht angewendet werden; Datei unverändert`,
  },
});
