import { catalog } from '../../i18n/catalog.ts';

export const m = catalog({
  en: {
    invalidRefName: (name: string) => `Invalid ref name: »${name}«`,
    invalidRef: (file: string) => `${file}: invalid ref content`,
    invalidPackedRefs: (file: string, line: number) => `${file}:${line}: invalid packed-refs line`,
    symrefTooDeep: (name: string) => `${name}: symbolic refs nested too deeply`,
  },
  de: {
    invalidRefName: (name: string) => `Ungültiger Ref-Name: »${name}«`,
    invalidRef: (file: string) => `${file}: ungültiger Ref-Inhalt`,
    invalidPackedRefs: (file: string, line: number) =>
      `${file}:${line}: ungültige Zeile in packed-refs`,
    symrefTooDeep: (name: string) => `${name}: symbolische Refs zu tief verschachtelt`,
  },
});
