import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    issueNotFound: (id: string) => `Issue ${id} is not in the working copy of backstube`,
    changedSincePlan: (id: string) =>
      `Issue ${id} changed since this action was planned; the next tick re-evaluates it`,
  },
  de: {
    issueNotFound: (id: string) => `Issue ${id} steht nicht in der Arbeitskopie von backstube`,
    changedSincePlan: (id: string) =>
      `Issue ${id} hat sich seit der Planung dieser Aktion geändert; der nächste Tick bewertet neu`,
  },
});
