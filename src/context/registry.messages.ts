import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    backlogNotRegistered: (name: string) => `Backlog '${name}' is not registered`,
    backlogOtherRemote: (name: string, remote: string) =>
      `Backlog '${name}' is already registered with a different remote: ${remote}`,
    remoteAlreadyRegistered: (other: string) =>
      `The remote is already registered as backlog '${other}'`,
    alreadyBound: (name: string, bound: string) => `Backlog '${name}' is already bound to ${bound}`,
    alreadyBoundHint: (name: string, configPath: string) =>
      `Change or remove backlogs.${name}.path in ${configPath}`,
    severalBoundPaths: (name: string, paths: readonly string[]) =>
      `Backlog '${name}' has several bound working copies (${paths.join(', ')}); this host keeps one per backlog`,
    severalBoundPathsHint: (name: string) =>
      `backe config edit: keep one of them as backlogs.${name}.path and remove backlogs.${name}.paths`,
  },
  de: {
    backlogNotRegistered: (name: string) => `Backlog »${name}« ist nicht registriert`,
    backlogOtherRemote: (name: string, remote: string) =>
      `Backlog »${name}« ist bereits mit einer anderen Remote registriert: ${remote}`,
    remoteAlreadyRegistered: (other: string) =>
      `Die Remote ist bereits als Backlog »${other}« registriert`,
    alreadyBound: (name: string, bound: string) =>
      `Backlog »${name}« ist schon an ${bound} gebunden`,
    alreadyBoundHint: (name: string, configPath: string) =>
      `backlogs.${name}.path in ${configPath} ändern oder entfernen`,
    severalBoundPaths: (name: string, paths: readonly string[]) =>
      `Backlog »${name}« hat mehrere gebundene Arbeitskopien (${paths.join(', ')}); dieser Host hält eine je Backlog`,
    severalBoundPathsHint: (name: string) =>
      `backe config edit: einen davon als backlogs.${name}.path behalten und backlogs.${name}.paths entfernen`,
  },
});
