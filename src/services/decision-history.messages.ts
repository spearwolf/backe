import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    notRecomputable: (message: string) => `backlog.migrate cannot be recomputed: ${message}`,
    adminsOnly: (actor: string) => `backlog.migrate: ${actor} is not an admin`,
    fromCommitMismatch: (id: string, sha: string) =>
      `backlog.migrate: from_commit ${sha} of ${id} is not the commit that last brought it to done`,
    recordedDiffers: 'backlog.migrate: the recorded operation does not match the history',
    differsFromHistory: (id: string, fields: string) =>
      `backlog.migrate: ${id} does not match the history (${fields})`,
    notMigrated: (id: string) => `backlog.migrate: ${id} is not migrated as the history demands`,
    unexpectedChange: (path: string) => `backlog.migrate: ${path} changes outside the migration`,
    configDiffers: 'backlog.migrate: .backe/backlog.jsonc must change in version only, to 2',
    unverifiable: (path: string, message: string) =>
      `backlog.migrate: ${path} unreadable: ${message}`,
  },
  de: {
    notRecomputable: (message: string) =>
      `backlog.migrate lässt sich nicht nachrechnen: ${message}`,
    adminsOnly: (actor: string) => `backlog.migrate: ${actor} ist kein Admin`,
    fromCommitMismatch: (id: string, sha: string) =>
      `backlog.migrate: from_commit ${sha} von ${id} ist nicht der Commit, der es zuletzt nach done brachte`,
    recordedDiffers: 'backlog.migrate: Die aufgezeichnete Operation passt nicht zur Historie',
    differsFromHistory: (id: string, fields: string) =>
      `backlog.migrate: ${id} passt nicht zur Historie (${fields})`,
    notMigrated: (id: string) =>
      `backlog.migrate: ${id} ist nicht umgestellt, wie die Historie es verlangt`,
    unexpectedChange: (path: string) =>
      `backlog.migrate: ${path} ändert sich außerhalb der Umstellung`,
    configDiffers: 'backlog.migrate: .backe/backlog.jsonc darf sich nur in version ändern, auf 2',
    unverifiable: (path: string, message: string) =>
      `backlog.migrate: ${path} nicht lesbar: ${message}`,
  },
});
