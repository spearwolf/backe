import { catalog } from '../i18n/catalog.ts';
import type { EscalationReason } from './actions.ts';
import { durationText, ORDER_KIND_EN, orderReportComment } from './backlog-texts.ts';
import type { Hanging, OrderReport } from './order-end.ts';
import type { OrderKind } from './read-model-types.ts';

type OrderName = { kind: OrderKind; ref: string };

/** Der Grund einer Eskalation (`backstube.md §2.7.4`) in Worten statt als Code. */
const ESCALATION_EN: Record<EscalationReason, string> = {
  attempts: 'the phase failed too often',
  review_rounds: 'too many review rounds',
  integrate_rounds: 'too many integrate rounds',
  repeated: 'the same error as the round before',
  oscillation: 'an error of an earlier round came back',
};

const ESCALATION_DE: Record<EscalationReason, string> = {
  attempts: 'die Phase ist zu oft gescheitert',
  review_rounds: 'zu viele Review-Runden',
  integrate_rounds: 'zu viele Integrate-Runden',
  repeated: 'derselbe Fehler wie in der Runde davor',
  oscillation: 'ein Fehler einer früheren Runde ist zurück',
};

/**
 * Die Zeilen einer Meldung `stuck`. Eine Entscheidung, auf die ein anderes hängendes Issue wartet,
 * steht schon in dessen Grund und fällt als eigene Zeile weg.
 */
function hangingLines(hanging: readonly Hanging[], reason: (h: Hanging) => string): string {
  const named = new Set(
    hanging.filter((h) => DECISION_KINDS.includes(h.kind)).flatMap((h) => h.on),
  );
  return hanging
    .filter((h) => !named.has(h.issue))
    .map((h) => `- ${h.issue} »${h.title}« (${reason(h)})`)
    .join('\n');
}

const DECISION_KINDS: readonly Hanging['kind'][] = ['decision', 'merge_approval', 'escalated'];

function reasonDe(h: Hanging): string {
  const on = h.on.join(', ');
  switch (h.kind) {
    case 'on_hold':
      return 'angehalten';
    case 'decision':
      return `wartet auf die Entscheidung ${on}`;
    case 'merge_approval':
      return `wartet auf die Freigabe zum Mergen ${on}`;
    case 'escalated':
      return `wartet auf die Entscheidung ${on} der Backstube`;
    case 'skip':
      return 'per backstube.skip ausgenommen';
    case 'assigned':
      return `zugewiesen an ${on}`;
    case 'waiting':
      return `wartet auf ${on}`;
    case 'allowlist':
      return `die Allowlist lehnt ${on} ab`;
  }
}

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
    escalated: (id: string, title: string, reason: EscalationReason) =>
      `${id} »${title}« is stuck (${ESCALATION_EN[reason]}) and needs a decision`,
    stalled: (id: string, title: string, phase: string) =>
      `${id} »${title}« timed out in phase ${phase}; the session was stopped`,
    question: (id: string, title: string, decisions: string[]) =>
      `${id} »${title}« is waiting for your decision: ${decisions.join(', ')}`,
    done: (r: OrderReport) => orderReportComment(r),
    stuck: (o: OrderName, hanging: readonly Hanging[]) =>
      `${ORDER_KIND_EN[o.kind]} ${o.ref} is stuck and waits for you:\n${hangingLines(hanging, (h) => h.reason)}`,
  },
  de: {
    escalated: (id: string, title: string, reason: EscalationReason) =>
      `${id} »${title}« kommt nicht weiter (${ESCALATION_DE[reason]}) und braucht eine Entscheidung`,
    stalled: (id: string, title: string, phase: string) =>
      `${id} »${title}« hat in der Phase ${phase} das Zeitlimit überschritten; die Session wurde beendet`,
    question: (id: string, title: string, decisions: string[]) =>
      `${id} »${title}« wartet auf deine Entscheidung: ${decisions.join(', ')}`,
    done: (r: OrderReport) => doneDe(r),
    stuck: (o: OrderName, hanging: readonly Hanging[]) =>
      `${KIND_DE[o.kind]} ${o.ref} hängt und wartet auf dich:\n${hangingLines(hanging, reasonDe)}`,
  },
});
