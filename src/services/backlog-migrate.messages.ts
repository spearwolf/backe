import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    adminsOnly: (handle: string) => `Only admins migrate the backlog; ${handle} is not an admin`,
    dryRunNeedsAdmin: (handle: string) => `The real run needs an admin; ${handle} is not an admin`,
    conflictsAfterPush: (ids: string) =>
      `The push round filed other units in the conflict store (${ids}); see backe sync status`,
    migrationSetAside: (reasons: string) =>
      `The migration was set aside in the push round: the remote state no longer matches the migration plan${reasons === '' ? '' : ` (${reasons})`}; the backlog stays on its format version`,
    migratedElsewhere: (sha: string) =>
      `The migration was set aside in the push round: the backlog is already migrated by someone else (commit ${sha})`,
    migrateAgainHint: 'Run backe backlog migrate again.',
  },
  de: {
    adminsOnly: (handle: string) => `Das Backlog stellen nur Admins um; ${handle} ist kein Admin`,
    dryRunNeedsAdmin: (handle: string) =>
      `Den echten Lauf macht nur ein Admin; ${handle} ist kein Admin`,
    conflictsAfterPush: (ids: string) =>
      `Die Push-Runde hat andere Einheiten in die Konfliktablage gelegt (${ids}); siehe backe sync status`,
    migrationSetAside: (reasons: string) =>
      `Die Umstellung wurde in der Push-Runde beiseitegelegt: Der Stand des Remotes passt nicht mehr zum Plan der Umstellung${reasons === '' ? '' : ` (${reasons})`}; das Backlog bleibt auf seiner Formatversion`,
    migratedElsewhere: (sha: string) =>
      `Die Umstellung wurde in der Push-Runde beiseitegelegt: Das Backlog ist schon umgestellt, von jemand anderem (Commit ${sha})`,
    migrateAgainHint: 'backe backlog migrate erneut ausführen.',
  },
});
