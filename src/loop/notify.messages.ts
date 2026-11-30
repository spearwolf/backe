import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    escalated: (id: string, title: string, reason: string) =>
      `${id} »${title}« is stuck (${reason}) and needs a decision`,
    stalled: (id: string, title: string, phase: string) =>
      `${id} »${title}« timed out in phase ${phase}; the session was stopped`,
    question: (id: string, title: string, decisions: string[]) =>
      `${id} »${title}« is waiting for your decision: ${decisions.join(', ')}`,
  },
  de: {
    escalated: (id: string, title: string, reason: string) =>
      `${id} »${title}« kommt nicht weiter (${reason}) und braucht eine Entscheidung`,
    stalled: (id: string, title: string, phase: string) =>
      `${id} »${title}« hat in der Phase ${phase} das Zeitlimit überschritten; die Session wurde beendet`,
    question: (id: string, title: string, decisions: string[]) =>
      `${id} »${title}« wartet auf deine Entscheidung: ${decisions.join(', ')}`,
  },
});
