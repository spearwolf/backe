import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    adminsOnly: (actor: string) => `Only admins migrate the backlog; ${actor} is not an admin`,
    migrationStale:
      'The migration no longer fits the backlog: decisions changed since it was planned',
    migrationStaleHint: 'Run backe backlog migrate again.',
  },
  de: {
    adminsOnly: (actor: string) => `Das Backlog stellen nur Admins um; ${actor} ist kein Admin`,
    migrationStale:
      'Die Umstellung passt nicht mehr zum Backlog: Entscheidungen haben sich seit ihrer Planung geändert',
    migrationStaleHint: 'backe backlog migrate erneut ausführen.',
  },
});
