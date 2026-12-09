import type { Issue } from '../../core/schemas.ts';
import type { Action, Rule } from '../actions.ts';
import { isEscalation } from '../attention.ts';
import { isDecision } from '../decision-read.ts';
import { backstubeView } from '../workflows.ts';
import { orderOf } from './shared.ts';

const SETTLED = ['done', 'cancelled', 'rejected'];

/**
 * Die offenen Entscheidungen eines Arbeits-Issues nach `backstube.md §2.10.1`: Ziele seines
 * `blocked_by` mit `type: decision` (rueckfragen.md §2.11.4), dem Menschen zugewiesen und noch nicht `done`, `cancelled`
 * oder `rejected`; in der Reihenfolge von `blocked_by`. Das umfasst Rückfragen, Split-Freigaben
 * und Eskalationen. Ein Ziel, das `blockers` nicht kennt, zählt nicht.
 */
export function openDecisions(issue: Issue, blockers: Map<string, Issue>, human: string): Issue[] {
  const open: Issue[] = [];
  for (const id of issue.blocked_by ?? []) {
    const blocker = blockers.get(id);
    if (
      blocker !== undefined &&
      isDecision(blocker) &&
      blocker.assignee === human &&
      !SETTLED.includes(blocker.state)
    ) {
      open.push(blocker);
    }
  }
  return open;
}

/**
 * Regel 2.12 aus `backstube.md §2.9.3`: Rückfrage offen. Ein Issue im Umfang eines Auftrags oder
 * bei einem Slot, das auf `blocked` auf offene Entscheidungen wartet, bekommt `announce_questions`,
 * sobald unter ihnen eine ID ist, die `ask_seen` nicht abdeckt; gemeldet wird nur, wenn eine der
 * neuen keine Eskalation ist, also eine Rückfrage oder eine Freigabe (Eskalationen melden sich als
 * `escalated`, §2.7.4). Ist das
 * Issue nicht mehr `blocked`, fällt `ask_seen` weg. Die Regel gehört zur Antwort, nicht zur
 * Arbeit: Die Notbremse hält sie nicht an (§2.6.5).
 */
export const questions: Rule = (s, p) => {
  const out: Action[] = [];
  const ordered = new Set([...s.orderIssues.values()].flat());
  for (const [id, issue] of s.issues) {
    if (p.touched.has(id) || backstubeView(issue).skip) continue;
    if (!ordered.has(id) && !p.cfg.slots.includes(issue.assignee ?? '')) continue;
    const seen = s.askSeen.get(id);
    if (issue.state !== 'blocked') {
      if (seen !== undefined) out.push({ rule: '2.12', kind: 'forget_questions', issue: id });
      continue;
    }
    const open = openDecisions(issue, s.blockers, p.cfg.human);
    const fresh = open.filter((d) => !(seen ?? []).includes(d.id as string));
    if (fresh.length === 0) continue;
    const order = orderOf(s, id)?.id;
    out.push({
      rule: '2.12',
      kind: 'announce_questions',
      issue: id,
      decisions: open.map((d) => d.id as string).sort(),
      notify: fresh.some((d) => !isEscalation(d)),
      ...(order === undefined ? {} : { order }),
    });
  }
  return out;
};
