import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    notDecision: (id: string) => `${id} is not a decision`,
    notDecidable: (id: string, state: string) =>
      `${id} is ${state}; only a todo or on_hold decision can be answered`,
    reopenHint: (id: string) => `To ask again: backe issue reopen ${id}`,
    answeredDifferently: (id: string) => `${id} has already been answered differently`,
  },
  de: {
    notDecision: (id: string) => `${id} ist keine Entscheidung`,
    notDecidable: (id: string, state: string) =>
      `${id} ist ${state}; nur eine Entscheidung in todo oder on_hold lässt sich beantworten`,
    reopenHint: (id: string) => `Zum erneuten Fragen: backe issue reopen ${id}`,
    answeredDifferently: (id: string) => `${id} wurde schon anders beantwortet`,
  },
});
