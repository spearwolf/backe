import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    pathMissing: (path: string) => `${path} does not exist`,
    noCloneNoUrl: (path: string) => `${path} is not inside a git clone, and no --url was given`,
    entryKept: (nick: string, what: string) =>
      `Repo '${nick}' already exists with other ${what}; the entry stays unchanged (to change it: backe repo rm ${nick}, then backe repo add again)`,
    bindFailed: (nick: string, path: string, reason: string) =>
      `Repo '${nick}' was added, but binding it to ${path} failed: ${reason}; backe repo add ${path} --name ${nick} binds it`,
    noCloneNoUrlHint: 'backe repo add <path> in a clone, or backe repo add --url <url>',
  },
  de: {
    pathMissing: (path: string) => `${path} existiert nicht`,
    noCloneNoUrl: (path: string) => `${path} liegt in keinem Git-Clone, und --url fehlt`,
    entryKept: (nick: string, what: string) =>
      `Repo »${nick}« existiert schon mit anderen Angaben (${what}); der Eintrag bleibt unverändert (zum Ändern: backe repo rm ${nick}, dann backe repo add erneut)`,
    bindFailed: (nick: string, path: string, reason: string) =>
      `Repo »${nick}« ist angelegt, ließ sich aber nicht an ${path} binden: ${reason}; backe repo add ${path} --name ${nick} bindet es`,
    noCloneNoUrlHint: 'backe repo add <pfad> in einem Clone, oder backe repo add --url <url>',
  },
});
