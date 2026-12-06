import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    registered: (nick: string, path: string) => `Project repo '${nick}' bound to ${path}`,
    bindFailed: (nick: string, path: string, reason: string) =>
      `Project repo '${nick}' could not be bound to ${path}: ${reason}; the next write in this clone binds it`,
    rootBoundToOther: (nick: string, path: string, other: string, backlog: string) =>
      `Project repo '${nick}' is not bound to ${path}, because '${other}' is already bound there; ` +
      `backe config set backlogs.${backlog}.repos.${other} --unset or backe repo rm ${other} frees the path`,
    unnamed: 'No nick is free for the project repo of this clone',
    unnamedHint: 'backe repo add --name <nick>',
  },
  de: {
    registered: (nick: string, path: string) => `Project-Repo »${nick}« an ${path} gebunden`,
    bindFailed: (nick: string, path: string, reason: string) =>
      `Project-Repo »${nick}« ließ sich nicht an ${path} binden: ${reason}; der nächste Write in diesem Clone bindet es`,
    rootBoundToOther: (nick: string, path: string, other: string, backlog: string) =>
      `Project-Repo »${nick}« ist nicht an ${path} gebunden, denn dort ist schon »${other}« gebunden; ` +
      `backe config set backlogs.${backlog}.repos.${other} --unset oder backe repo rm ${other} gibt den Pfad frei`,
    unnamed: 'Für das Project-Repo dieses Clones ist kein Nick frei',
    unnamedHint: 'backe repo add --name <nick>',
  },
});
