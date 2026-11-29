import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    syntax: (file: string, line: number, code: string) => `${file}:${line}: ${code}`,
    editNotApplied: (file: string) => `Edit to ${file} could not be applied; file unchanged`,
  },
  de: {
    syntax: (file: string, line: number, code: string) => `${file}:${line}: ${code}`,
    editNotApplied: (file: string) =>
      `Edit an ${file} konnte nicht angewendet werden; Datei unverändert`,
  },
});
