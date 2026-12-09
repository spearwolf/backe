import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    settledDependency: (id: string, list: string) =>
      `${id} depends on cancelled or rejected issues: ${list}`,
    kindProp: (ids: string) =>
      `${ids}: props.kind: decision does not make a decision; create it with --type decision`,
    notDone: (id: string, odd: string) => `${id} (not done: ${odd})`,
    allBlockersSettled: (parts: string) => `All blockers settled, can be unblocked: ${parts}`,
  },
  de: {
    settledDependency: (id: string, list: string) =>
      `${id} hängt von abgebrochenen oder abgelehnten Issues ab: ${list}`,
    kindProp: (ids: string) =>
      `${ids}: props.kind: decision macht noch keine Entscheidung; sie mit --type decision anlegen`,
    notDone: (id: string, odd: string) => `${id} (nicht erledigt: ${odd})`,
    allBlockersSettled: (parts: string) => `Alle Blocker erledigt, entblockbar: ${parts}`,
  },
});
