import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    configPathNotObject: (path: string) =>
      `Config path '${path}' runs through a value that is not an object`,
  },
  de: {
    configPathNotObject: (path: string) =>
      `Config-Pfad »${path}« läuft durch einen Wert, der kein Objekt ist`,
  },
});
