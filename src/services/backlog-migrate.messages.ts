import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    adminsOnly: (handle: string) => `Only admins migrate the backlog; ${handle} is not an admin`,
    dryRunNeedsAdmin: (handle: string) => `The real run needs an admin; ${handle} is not an admin`,
    conflictsAfterPush: (ids: string) =>
      `The push round filed units in the conflict store (${ids}); check backe sync and run backe backlog migrate again if the migration is among them`,
  },
  de: {
    adminsOnly: (handle: string) => `Das Backlog stellen nur Admins um; ${handle} ist kein Admin`,
    dryRunNeedsAdmin: (handle: string) =>
      `Den echten Lauf macht nur ein Admin; ${handle} ist kein Admin`,
    conflictsAfterPush: (ids: string) =>
      `Die Push-Runde hat Einheiten in die Konfliktablage gelegt (${ids}); backe sync prüfen und backe backlog migrate erneut ausführen, wenn die Umstellung darunter ist`,
  },
});
