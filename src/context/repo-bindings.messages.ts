import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    backlogNotRegistered: (name: string) => `Backlog '${name}' is not registered`,
    nickBoundElsewhere: (nick: string, path: string) => `'${nick}' is already bound to ${path}`,
    pathBoundToOther: (path: string, other: string) => `${path} is already bound to '${other}'`,
    setHint: (backlog: string, nick: string) =>
      `backe config set backlogs.${backlog}.repos.${nick} <path>`,
    unsetHint: (backlog: string, nick: string) =>
      `backe config set backlogs.${backlog}.repos.${nick} --unset`,
  },
  de: {
    backlogNotRegistered: (name: string) => `Backlog »${name}« ist nicht registriert`,
    nickBoundElsewhere: (nick: string, path: string) => `»${nick}« ist bereits an ${path} gebunden`,
    pathBoundToOther: (path: string, other: string) => `${path} ist bereits an »${other}« gebunden`,
    setHint: (backlog: string, nick: string) =>
      `backe config set backlogs.${backlog}.repos.${nick} <pfad>`,
    unsetHint: (backlog: string, nick: string) =>
      `backe config set backlogs.${backlog}.repos.${nick} --unset`,
  },
});
