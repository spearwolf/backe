import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    missingRef: 'missing',
    childrenProgress: (settled: number, total: number) => `${settled}/${total} done`,
    pausedFrom: (state: string) => `(from ${state})`,
    blockedBy: (blockers: string) => `blocked by ${blockers}`,
    recommended: '(recommended)',
    decideHint: (id: string, own: boolean) =>
      `Answer: backe issue decide ${id} <option> [--reason <text>]${own ? ' or --own <text>' : ''}`,
  },
  de: {
    missingRef: 'fehlt',
    childrenProgress: (settled: number, total: number) => `${settled}/${total} erledigt`,
    pausedFrom: (state: string) => `(aus ${state})`,
    blockedBy: (blockers: string) => `blockiert von ${blockers}`,
    recommended: '(Vorschlag)',
    decideHint: (id: string, own: boolean) =>
      `Antwort: backe issue decide ${id} <option> [--reason <text>]${own ? ' oder --own <text>' : ''}`,
  },
});
