import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    registered: (nick: string, path: string) => `Project repo '${nick}' bound to ${path}`,
    bindFailed: (nick: string, path: string, reason: string) =>
      `Project repo '${nick}' could not be bound to ${path}: ${reason}; the next write in this clone binds it`,
    unnamed: 'No nick is free for the project repo of this clone',
    unnamedHint: 'backe repo add --name <nick>',
  },
  de: {
    registered: (nick: string, path: string) => `Project-Repo »${nick}« an ${path} gebunden`,
    bindFailed: (nick: string, path: string, reason: string) =>
      `Project-Repo »${nick}« ließ sich nicht an ${path} binden: ${reason}; der nächste Write in diesem Clone bindet es`,
    unnamed: 'Für das Project-Repo dieses Clones ist kein Nick frei',
    unnamedHint: 'backe repo add --name <nick>',
  },
});
