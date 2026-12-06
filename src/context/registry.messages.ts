import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    backlogNotRegistered: (name: string) => `Backlog '${name}' is not registered`,
    backlogOtherRemote: (name: string, remote: string) =>
      `Backlog '${name}' is already registered with a different remote: ${remote}`,
    remoteAlreadyRegistered: (other: string) =>
      `The remote is already registered as backlog '${other}'`,
  },
  de: {
    backlogNotRegistered: (name: string) => `Backlog »${name}« ist nicht registriert`,
    backlogOtherRemote: (name: string, remote: string) =>
      `Backlog »${name}« ist bereits mit einer anderen Remote registriert: ${remote}`,
    remoteAlreadyRegistered: (other: string) =>
      `Die Remote ist bereits als Backlog »${other}« registriert`,
  },
});
