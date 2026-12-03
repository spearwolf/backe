import { catalog } from '../i18n/catalog.ts';
import { durationText, ORDER_KIND_EN, orderReportComment } from './backlog-texts.ts';
import type { Hanging, OrderReport } from './order-end.ts';
import type { OrderKind } from './read-model-types.ts';

type OrderName = { kind: OrderKind; ref: string };

const hangingLines = (hanging: readonly Hanging[]): string =>
  hanging.map((h) => `- ${h.issue} »${h.title}« (${h.reason})`).join('\n');

const KIND_DE = { sprint: 'Sprint', issue: 'Issue', project: 'Projekt' } as const;

function doneDe(r: OrderReport): string {
  const lines = [`${KIND_DE[r.kind]} ${r.ref} ist fertig nach ${durationText(r.duration_s)}.`];
  for (const { repo, issues } of r.repos) {
    for (const i of issues) {
      lines.push(`- ${i.issue} ${i.title}: Merge-Commit ${repo}@${i.commit.slice(0, 7)}`);
    }
  }
  for (const i of r.without_commit) lines.push(`- ${i.issue} ${i.title}: kein Merge-Commit`);
  for (const i of r.dropped) lines.push(`- ${i.issue} ${i.title}: ${i.state}`);
  lines.push(`Rückfragen an dich: ${r.questions}; vorab entschieden: ${r.predecided}.`);
  if (r.sprint_closed) lines.push('Der Sprint ist geschlossen.');
  return lines.join('\n');
}

export const m = catalog({
  en: {
    escalated: (id: string, title: string, reason: string) =>
      `${id} »${title}« is stuck (${reason}) and needs a decision`,
    stalled: (id: string, title: string, phase: string) =>
      `${id} »${title}« timed out in phase ${phase}; the session was stopped`,
    question: (id: string, title: string, decisions: string[]) =>
      `${id} »${title}« is waiting for your decision: ${decisions.join(', ')}`,
    done: (r: OrderReport) => orderReportComment(r),
    stuck: (o: OrderName, hanging: readonly Hanging[]) =>
      `${ORDER_KIND_EN[o.kind]} ${o.ref} is stuck and waits for you:\n${hangingLines(hanging)}`,
  },
  de: {
    escalated: (id: string, title: string, reason: string) =>
      `${id} »${title}« kommt nicht weiter (${reason}) und braucht eine Entscheidung`,
    stalled: (id: string, title: string, phase: string) =>
      `${id} »${title}« hat in der Phase ${phase} das Zeitlimit überschritten; die Session wurde beendet`,
    question: (id: string, title: string, decisions: string[]) =>
      `${id} »${title}« wartet auf deine Entscheidung: ${decisions.join(', ')}`,
    done: (r: OrderReport) => doneDe(r),
    stuck: (o: OrderName, hanging: readonly Hanging[]) =>
      `${KIND_DE[o.kind]} ${o.ref} hängt und wartet auf dich:\n${hangingLines(hanging)}`,
  },
});
