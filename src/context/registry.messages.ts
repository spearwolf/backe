import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    backlogNotRegistered: (name: string) => `Backlog '${name}' is not registered`,
    backlogOtherRemote: (name: string, remote: string) =>
      `Backlog '${name}' is already registered with a different remote: ${remote}`,
    remoteAlreadyRegistered: (other: string) =>
      `The remote is already registered as backlog '${other}'`,
    cloneOutsideHome: (path: string, physical: string, home: string) =>
      `The working copy ${path} resolves to ${physical}, outside BACKE_HOME (${home})`,
    cloneOutsideHomeHint: 'Remove the symlink; the working copy lives under BACKE_HOME only',
  },
  de: {
    backlogNotRegistered: (name: string) => `Backlog »${name}« ist nicht registriert`,
    backlogOtherRemote: (name: string, remote: string) =>
      `Backlog »${name}« ist bereits mit einer anderen Remote registriert: ${remote}`,
    remoteAlreadyRegistered: (other: string) =>
      `Die Remote ist bereits als Backlog »${other}« registriert`,
    cloneOutsideHome: (path: string, physical: string, home: string) =>
      `Die Arbeitskopie ${path} führt nach ${physical}, außerhalb von BACKE_HOME (${home})`,
    cloneOutsideHomeHint: 'Den Symlink entfernen; die Arbeitskopie liegt nur unter BACKE_HOME',
  },
});
