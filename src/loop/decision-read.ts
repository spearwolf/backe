/**
 * Wie die Backstube Entscheidungen liest (rueckfragen.md §2.11.4): Eine Entscheidung ist ein Issue
 * mit `type: decision`, ihre Wahl steht in `answer.chosen`. Rückfragen, Freigaben und Eskalationen
 * unterscheidet die Backstube an Assignee, Ersteller und ihren `backstube.*`-Properties, nicht
 * mehr an einer Property `kind`.
 */
import type { Answer, Issue } from '../core/schemas.ts';

/**
 * Ab dieser Formatversion kennt das Backlog den Typ; vorher laufen `loop run` und `start` nicht
 * (rueckfragen.md §2.11.6).
 */
export const DECISION_FORMAT = 2;

export const isDecision = (i: Pick<Issue, 'type'>): boolean => i.type === 'decision';

/** Die gewählte Option bzw. bei `decision.multi` die Liste; ohne Antwort oder bei eigener nichts. */
export const chosenOf = (i: Pick<Issue, 'answer'>): string | string[] | undefined =>
  i.answer?.chosen;

/**
 * Das alte Label eines Vetos (rueckfragen.md §2.11.2, §2.7): die Antwort aus dem jüngsten
 * Transition-Kommentar, sofern er eine trägt, als Titel der Optionen bzw. als eigene Antwort. Ein
 * Key, den `decision.options` nicht mehr kennt, steht für sich. Nur zur Anzeige: Der Kommentar ist
 * nicht an die entfernte Antwort gebunden, nur sein Autor wird geprüft.
 */
export function vetoedLabel(
  issue: Pick<Issue, 'decision'>,
  comments: readonly { kind?: string; answer?: Answer }[],
): string | undefined {
  // Ein Reopen aus `rejected` trägt keine Antwort; eine ältere ist dann nicht die vetierte.
  const answer = comments.findLast((c) => c.kind === 'transition')?.answer;
  return answer === undefined ? undefined : answerLabel(issue, answer);
}

/** Eine Antwort als Label: die eigene, sonst die Titel der gewählten Optionen. */
export function answerLabel(issue: Pick<Issue, 'decision'>, answer: Answer): string {
  if (answer.own !== undefined) return answer.own;
  const options = issue.decision?.options ?? [];
  const title = (key: string) => options.find((o) => o.key === key)?.title ?? key;
  return [answer.chosen ?? []].flat().map(title).join(', ');
}
