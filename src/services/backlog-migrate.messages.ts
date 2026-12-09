import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    adminsOnly: (handle: string) => `Only admins migrate the backlog; ${handle} is not an admin`,
    dryRunNeedsAdmin: (handle: string) => `The real run needs an admin; ${handle} is not an admin`,
    conflictsAfterPush: (ids: string) =>
      `The push round filed other units in the conflict store (${ids}); see backe sync status`,
    migrationSetAside:
      'The migration was set aside in the push round: the remote changed decisions it converts; the backlog stays on its format version',
    migrateAgainHint: 'Run backe backlog migrate again.',
  },
  de: {
    adminsOnly: (handle: string) => `Das Backlog stellen nur Admins um; ${handle} ist kein Admin`,
    dryRunNeedsAdmin: (handle: string) =>
      `Den echten Lauf macht nur ein Admin; ${handle} ist kein Admin`,
    conflictsAfterPush: (ids: string) =>
      `Die Push-Runde hat andere Einheiten in die Konfliktablage gelegt (${ids}); siehe backe sync status`,
    migrationSetAside:
      'Die Umstellung wurde in der Push-Runde beiseitegelegt: Der Remote hat Entscheidungen geändert, die sie umstellt; das Backlog bleibt auf seiner Formatversion',
    migrateAgainHint: 'backe backlog migrate erneut ausführen.',
  },
});
