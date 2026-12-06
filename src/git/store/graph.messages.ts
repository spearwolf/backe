import { catalog } from '../../i18n/catalog.ts';

export const m = catalog({
  en: {
    objectMissing: (oid: string) => `Object »${oid}« is missing from the backlog repo`,
    wrongType: (oid: string, type: string) => `Object »${oid}« is not of type ${type}`,
  },
  de: {
    objectMissing: (oid: string) => `Objekt »${oid}« fehlt im Backlog-Repo`,
    wrongType: (oid: string, type: string) => `Objekt »${oid}« hat nicht den Typ ${type}`,
  },
});
