import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    missingRef: 'missing',
    childrenProgress: (settled: number, total: number) => `${settled}/${total} done`,
    pausedFrom: (state: string) => `(from ${state})`,
    blockedBy: (blockers: string) => `blocked by ${blockers}`,
    recommended: '(recommended)',
    decideHint: (id: string, option: boolean, own: boolean, multi = false) =>
      option
        ? `Answer: backe issue decide ${id} <option>${multi ? '...' : ''} [--reason <text>]${own ? ' or --own <text>' : ''}`
        : `Answer: backe issue decide ${id} --own <text> [--reason <text>]`,
    alsoOpen: 'Also open in this questionnaire:',
    answeredBy: (by: string, at: string) => `by ${by} at ${at}`,
  },
  de: {
    missingRef: 'fehlt',
    childrenProgress: (settled: number, total: number) => `${settled}/${total} erledigt`,
    pausedFrom: (state: string) => `(aus ${state})`,
    blockedBy: (blockers: string) => `blockiert von ${blockers}`,
    recommended: '(Vorschlag)',
    decideHint: (id: string, option: boolean, own: boolean, multi = false) =>
      option
        ? `Antwort: backe issue decide ${id} <option>${multi ? '...' : ''} [--reason <text>]${own ? ' oder --own <text>' : ''}`
        : `Antwort: backe issue decide ${id} --own <text> [--reason <text>]`,
    alsoOpen: 'Ebenfalls offen in diesem Fragebogen:',
    answeredBy: (by: string, at: string) => `von ${by} am ${at}`,
  },
});
