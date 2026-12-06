import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    repoNotFound: (name: string) => `Project repo '${name}' not found`,
    repoNotFoundHint: 'backe repo list shows the registered project repos',
    noLocalPath: (name: string) => `No local path for '${name}'`,
    addHint: (name: string) => `backe repo add <path> --name ${name}`,
    scanOrAddHint: (name: string) =>
      `backe repo scan <directory> or backe repo add <path> --name ${name}`,
    pathMissing: (path: string) => `${path} does not exist`,
    notSearchable: (path: string, code: string) => `${path} cannot be searched (${code})`,
  },
  de: {
    repoNotFound: (name: string) => `Project-Repo »${name}« nicht gefunden`,
    repoNotFoundHint: 'backe repo list zeigt die registrierten Project-Repos',
    noLocalPath: (name: string) => `Kein lokaler Pfad für »${name}«`,
    addHint: (name: string) => `backe repo add <pfad> --name ${name}`,
    scanOrAddHint: (name: string) =>
      `backe repo scan <verzeichnis> oder backe repo add <pfad> --name ${name}`,
    pathMissing: (path: string) => `${path} existiert nicht`,
    notSearchable: (path: string, code: string) => `${path} lässt sich nicht durchsuchen (${code})`,
  },
});
