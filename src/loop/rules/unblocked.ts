import type { Issue } from '../../core/schemas.ts';
import type { Action, Rule } from '../actions.ts';
import { chosenOf } from '../decision-read.ts';
import type { LoopSnapshot } from '../snapshot.ts';
import { backstubeView } from '../workflows.ts';
import { escalationReasons } from './budget.ts';
import { escalatedFailurePending, isAsking, sessions } from './shared.ts';

/** Die erledigten Blocker, die Entscheidungen der Backstube sind. */
function answeredByBackstube(issue: Issue, s: LoopSnapshot): Issue[] {
  return (issue.blocked_by ?? []).flatMap((id) => {
    const blocker = s.blockers.get(id);
    return blocker?.state === 'done' && blocker.creator === 'backstube' ? [blocker] : [];
  });
}

/**
 * Regel 2.5 aus `backstube.md §2.9.3`: Entsperrt. Ein Issue im Umfang eines Auftrags oder mit
 * einem Slot als Assignee, das `--unblockable` meldet, wird fortgesetzt; der Slot hält es auch
 * dann, wenn sein Auftrag beendet ist. War der Blocker eine beantwortete
 * Eskalation, setzt dieselbe Aktion `attempts` zurück und `round`, wenn eine Rundenbedingung
 * zutrifft oder eine eskalierte Zeile in `failures` ansteht (§2.7.4 »Fortsetzen nach der
 * Antwort«). Wählte der Mensch dort `hold`, trägt die Aktion die Entscheidung, und das Issue geht
 * auf `on_hold` statt weiterzulaufen. Wartet eine lebende Session des Issues auf ihre Rückfrage,
 * trägt die Aktion sie als `answer` (`rueckfragen.md §2.4`); steht es auf `asking` ohne eine
 * solche Session, entfernt `resume` den Status wie bei `waiting`.
 */
export const unblocked: Rule = (s, p) => {
  const out: Action[] = [];
  const ordered = new Set([...s.orderIssues.values()].flat());
  for (const [id, issue] of s.issues) {
    if (p.touched.has(id) || !s.unblockable.has(id) || backstubeView(issue).skip) continue;
    if (!ordered.has(id) && !p.cfg.slots.includes(issue.assignee ?? '')) continue;
    const answered = answeredByBackstube(issue, s);
    const escalation = answered.length > 0;
    // `hold` gibt es nur an einer Eskalation (`backstube.md §2.7.4`).
    const hold = answered.find((d) => chosenOf(d) === 'hold')?.id;
    // Eine eskalierte Zeile in `failures` war eine Rundengrenze, Wiederholung oder Oszillation.
    const resetRound =
      escalation &&
      (escalatedFailurePending(s, id) ||
        escalationReasons(issue, s, p.cfg, p.workflows).some((r) => r !== 'attempts'));
    // Wartet die Session noch live, bekommt sie die Antwort; ohne sie gilt `asking` wie `waiting`.
    const live = sessions(s).find((r) => r.issue_id === id && isAsking(r));
    const status = backstubeView(issue).status;
    out.push({
      rule: '2.5',
      kind: 'resume',
      issue: id,
      resetAttempts: escalation,
      resetRound,
      clearWaiting: status === 'waiting' || (status === 'asking' && live === undefined),
      ...(hold === undefined ? {} : { hold }),
      ...(live === undefined ? {} : { answer: { run: live.id, handle: live.handle } }),
    });
  }
  return out;
};
