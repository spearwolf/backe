import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    pathMissing: (path: string) => `${path} does not exist`,
    noCloneNoUrl: (path: string) => `${path} is not inside a git clone, and no --url was given`,
    entryKept: (nick: string, what: string) =>
      `Project repo '${nick}' already exists with other ${what}; the entry stays unchanged (to change it, edit repos/${nick}.md in the working copy shown by backe backlog show)`,
    bindFailed: (nick: string, path: string, reason: string) =>
      `Project repo '${nick}' was added, but binding it to ${path} failed: ${reason}; backe repo add ${path} --name ${nick} binds it`,
    unbindFailed: (nick: string, reason: string, backlog: string) =>
      `Project repo '${nick}' was removed, but its binding stays: ${reason}; backe config set backlogs.${backlog}.repos.${nick} --unset removes it`,
    backlogRepo: (path: string) =>
      `${path} is a backlog repo and never a project repo; no --url was given`,
    noCloneNoUrlHint: 'backe repo add <path> in a clone, or backe repo add --url <url>',
  },
  de: {
    pathMissing: (path: string) => `${path} existiert nicht`,
    noCloneNoUrl: (path: string) => `${path} liegt in keinem Git-Clone, und --url fehlt`,
    entryKept: (nick: string, what: string) =>
      `Project-Repo »${nick}« existiert schon mit anderen Angaben (${what}); der Eintrag bleibt unverändert (zum Ändern repos/${nick}.md in der Arbeitskopie bearbeiten, siehe backe backlog show)`,
    bindFailed: (nick: string, path: string, reason: string) =>
      `Project-Repo »${nick}« ist angelegt, ließ sich aber nicht an ${path} binden: ${reason}; backe repo add ${path} --name ${nick} bindet es`,
    unbindFailed: (nick: string, reason: string, backlog: string) =>
      `Project-Repo »${nick}« ist entfernt, seine Bindung blieb aber stehen: ${reason}; backe config set backlogs.${backlog}.repos.${nick} --unset entfernt sie`,
    backlogRepo: (path: string) =>
      `${path} ist ein Backlog-Repo und nie ein Project-Repo; --url fehlt`,
    noCloneNoUrlHint: 'backe repo add <pfad> in einem Clone, oder backe repo add --url <url>',
  },
});
