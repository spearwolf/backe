import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    unreadable: 'backe loop guard: the hook input on stdin is not JSON',
    mode: (mode: string) =>
      `backe loop guard: unknown mode »${mode}« (»worktree«, »repo«, »scratch«)`,
  },
  de: {
    unreadable: 'backe loop guard: Die Hook-Eingabe auf stdin ist kein JSON',
    mode: (mode: string) =>
      `backe loop guard: unbekannter Modus »${mode}« (»worktree«, »repo«, »scratch«)`,
  },
});
