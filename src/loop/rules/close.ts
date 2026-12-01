import type { Issue } from '../../core/schemas.ts';
import { isSettled } from '../../core/state.ts';
import type { Action, Rule } from '../actions.ts';
import { closePartStoppedText, holdText } from '../backlog-texts.ts';
import { backstubeView, resolveStart } from '../workflows.ts';
import { busyIdentities, dispatchPaused, orderOf, repoModeBusy, reservedSlots } from './shared.ts';

/** Die Backstube selbst, die einen Abschluss ohne Session schreibt (`backstube.md §2.2`). */
const BACKSTUBE = 'backstube';

/**
 * Soll Regel 2.6 das Issue abschließen? Auf Phase `close`, `todo` und ohne Assignee. Hat die
 * Backstube es selbst schon geclaimt (`in_progress`, Assignee `backstube`), bricht aber ein Tick
 * zwischen Claim und Abschluss-Batch ab, nimmt sie es wieder auf: Kein Slot hält es, Regel 3.1 sähe
 * es nie. Ist dann ein Teil wieder offen, plant die Regel `close_issue` zur Rückgabe des Claims.
 */
function closable(issue: Issue, withProposal: boolean): boolean {
  if (issue.state === 'todo') return issue.assignee === undefined;
  return !withProposal && issue.state === 'in_progress' && issue.assignee === BACKSTUBE;
}

/**
 * Regel 2.6 aus `backstube.md §2.9.3`: abschlussreif. Ein Issue auf Phase `close` mit mindestens
 * einem Sub-Issue im ganzen Backlog (`parts`, auch außerhalb des Auftrags), dessen Sub-Issues alle
 * erledigt sind (`done`, `cancelled`, `rejected`), schließt die Backstube nach §2.5.5 ab. Ist ein
 * Teil `cancelled` oder `rejected`, schließt sie nicht stillschweigend: `hold` mit Hinweis auf den ersten solchen Teil; auf
 * `on_hold` passt das Issue nicht mehr auf `todo`, der Hold kommt also nur einmal. Sonst ohne
 * Proposal-Bezug `close_issue` (ohne Slot), mit Proposal-Bezug `claim_close` im ersten freien Slot
 * (nicht belegt, kein eigenes Issue; wie Regel 3.2). Hält die Notbremse den Dispatch für das Issue
 * an (`dispatchPaused`), plant die Regel dafür nichts. Mit offenen Teilen ist es nicht bereit
 * (`backe.md §2.22`); nur ein eigener Claim der Backstube (`in_progress`) plant dann `close_issue`, und
 * der Executor gibt ihn zurück in den Wartezustand nach dem Split.
 */
export const close: Rule = (s, p) => {
  const out: Action[] = [];
  const busy = busyIdentities(s, p.planned);
  const reserved = reservedSlots(s, p.planned);
  for (const [id, issue] of s.issues) {
    const view = backstubeView(issue);
    if (p.touched.has(id) || view.phase !== 'close' || view.skip) continue;
    if (!closable(issue, view.proposal !== undefined)) continue;
    const parts = s.parts.get(id) ?? [];
    if (parts.length === 0) continue;
    if (dispatchPaused(s, issue, p)) continue;
    if (!parts.every((part) => isSettled(part.state))) {
      // Ein eigener Claim mit inzwischen offenem Teil: `close_issue` gibt ihn zurück (§2.5.5, Punkt 5).
      if (issue.state === 'in_progress') out.push({ rule: '2.6', kind: 'close_issue', issue: id });
      continue;
    }
    const stopped = parts.find((part) => part.state === 'cancelled' || part.state === 'rejected');
    if (stopped !== undefined) {
      const reason = closePartStoppedText(stopped.id as string, stopped.state);
      out.push({ rule: '2.6', kind: 'hold', issue: id, reason });
      continue;
    }
    if (view.proposal === undefined) {
      out.push({ rule: '2.6', kind: 'close_issue', issue: id });
      continue;
    }
    const plan = resolveStart(issue, orderOf(s, id), p.cfg, p.workflows);
    if ('hold' in plan) {
      out.push({ rule: '2.6', kind: 'hold', issue: id, reason: holdText(plan.hold) });
      continue;
    }
    if ('reset' in plan) {
      out.push({ rule: '2.6', kind: 'reset_phase', issue: id, ...plan.reset });
      continue;
    }
    const slot = p.cfg.slots.find((name) => !busy.has(name) && !reserved.has(name));
    if (slot === undefined || repoModeBusy(s, issue, { ...p, planned: [...p.planned, ...out] })) {
      continue;
    }
    busy.add(slot);
    out.push({ rule: '2.6', kind: 'claim_close', issue: id, slot, plan });
  }
  return out;
};
