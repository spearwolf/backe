import type { Issue } from '../../core/schemas.ts';
import type { Action, Rule } from '../actions.ts';
import { heldAtAllowlist } from '../allowlist-hold.ts';
import { docsChangesText, holdText } from '../backlog-texts.ts';
import type { MergeJobRow } from '../db/tables.ts';
import { inDocsLoop, SPLIT_FILE } from '../split.ts';
import { backstubeView, INTEGRATE_PHASE, pickWorkflow, resolveStart } from '../workflows.ts';
import {
  busyIdentities,
  dispatchPaused,
  failureEscalation,
  hasOpenMergeJob,
  hasSession,
  heldCandidates,
  identityOf,
  orderOf,
  pendingFailure,
  repoModeBusy,
  startFlags,
} from './shared.ts';

/**
 * Regel 3.1 aus `backstube.md §2.9.3`: erst fertig machen. Ein gehaltenes Issue ohne Session
 * startet die Phase aus `backstube.phase`: ohne Status die aktuelle, nach `done` die, auf die der
 * Worker schon weitergesetzt hat, nach `failed` oder `stalled` mit Restbudget dieselbe. Eine
 * Phase mit `role: reviewer` läuft als `cfg.reviewer`, sofern der frei ist; jede Identität trägt
 * eine Session (§2.2). Die Merge-Phase stellt einen Job ein, sofern keiner offen ist und keine
 * `integrate`-Runde aus dem jüngsten Job ansteht (`pendingFailure`). Steht ein gehaltenes Issue
 * ohne Session auf `waiting`, hat der Mensch es selbst fortgesetzt (`resume`, Regel 2.5 plant das
 * nicht): Die Phase startet ohne Fehlversuch.
 *
 * Steht eine an und erkennt Regel 2.4 an ihr nichts (oder hat sie schon eskaliert und der Mensch
 * hat geantwortet), startet die `integrate`-Runde im Slot des Assignees (`start_integrate`,
 * `backstube.md §2.6.4`), wie jeder Start erst bei freier Identität und ohne Notbremse. Das gilt
 * in Phase `merge` und in Phase `integrate`, falls ein Abbruch zwischen dem Batch der Runde und
 * `failures.feedback` lag.
 *
 * Hängt `split.json` an einem Issue mit `backstube.status: done`, dessen Phase nicht `merge`,
 * `integrate` oder `close` ist, handelt statt eines Starts der Split darauf (`split`,
 * `backstube.md §2.5.5`); ein offener Merge-Job lässt ihn warten. Er belegt keine Identität. In
 * der Doku-Merge-Schleife (`inDocsLoop`) gehört das Manifest dem Doku-Job, und es gibt keinen Split.
 * Steht ein Issue dort nach »changes« im Review auf einer Slot-Phase außer `integrate` und `close`,
 * hält die Regel es an (`docsChangesRequested`).
 *
 * Im Modus `repo` startet die Phase nur, wenn kein anderes Issue desselben Repos eine Session hat
 * oder in diesem Tick startet (`repoModeBusy`); sie wartet auf den nächsten Tick.
 *
 * Die Zähler (`resetAttempts`, `bumpRound`) leitet `startFlags` ab. Hält die Notbremse den
 * Dispatch für das Issue an (`dispatchPaused`), plant die Regel dafür nichts.
 */
export const continuePhases: Rule = (s, p) => {
  const out: Action[] = [];
  const busy = busyIdentities(s, p.planned);
  for (const [id, issue] of heldCandidates(s, p)) {
    if (hasSession(s, id) || dispatchPaused(s, issue, p)) continue;
    const view = backstubeView(issue);
    if (view.status === 'running') continue;
    const { workflow } = pickWorkflow(view, orderOf(s, id), p.cfg);
    // Ein unbekannter Workflow fällt durch: `resolveStart` hält das Issue mit `unknown_workflow` an.
    if (splitPending(issue) && !inDocsLoop(s.mergeJobs, id) && p.workflows.has(workflow)) {
      if (hasOpenMergeJob(s, id)) continue;
      out.push({ rule: '3.1', kind: 'split', issue: id, workflow });
      continue;
    }
    const failed = view.status === 'failed' || view.status === 'stalled';
    if (failed && view.attempts >= p.cfg.limits.attempts) continue;
    // Hängt an der Allowlist: erst neu starten, wenn sie die abgelehnten Anfragen erlaubt.
    if (failed && heldAtAllowlist(s, issue, p) !== undefined) continue;
    const plan = resolveStart(issue, orderOf(s, id), p.cfg, p.workflows);
    if ('hold' in plan) {
      out.push({ rule: '3.1', kind: 'hold', issue: id, reason: holdText(plan.hold) });
      continue;
    }
    if ('reset' in plan) {
      out.push({ rule: '3.1', kind: 'reset_phase', issue: id, ...plan.reset });
      continue;
    }
    if (docsChangesRequested(s.mergeJobs, id, plan.phase)) {
      const reason = docsChangesText(plan.phase.name);
      out.push({ rule: '3.1', kind: 'hold', issue: id, reason });
      continue;
    }
    const integrating = plan.phase.role === 'backstube' || plan.phase.name === 'integrate';
    if (integrating && hasOpenMergeJob(s, id)) continue;
    const failure = pendingFailure(s, id);
    if (integrating && failure !== undefined) {
      // Wiederholung, Oszillation oder Rundengrenze: Regel 2.4 ist am Zug, nicht `integrate`.
      if (failureEscalation(s, id, p.cfg) !== undefined) continue;
      const integrate = resolveStart(withIntegrate(issue), orderOf(s, id), p.cfg, p.workflows);
      if ('hold' in integrate) {
        out.push({ rule: '3.1', kind: 'hold', issue: id, reason: holdText(integrate.hold) });
        continue;
      }
      // `integrate` löst nur in einem Workflow mit `merge` auf; der Plan der Phase `integrate`
      // stand oben schon, ein Rücksetzer hier ist daher nicht erreichbar.
      if ('reset' in integrate) continue;
      const slot = issue.assignee as string;
      if (busy.has(slot) || repoModeBusy(s, issue, { ...p, planned: [...p.planned, ...out] }))
        continue;
      busy.add(slot);
      out.push({
        rule: '3.1',
        kind: 'start_integrate',
        issue: id,
        slot,
        plan: integrate,
        failure: failure.id,
      });
      continue;
    }
    if (plan.phase.role === 'backstube') {
      out.push({ rule: '3.1', kind: 'enqueue_merge', issue: id });
      continue;
    }
    const slot = identityOf(plan, issue, p.cfg);
    if (busy.has(slot) || repoModeBusy(s, issue, { ...p, planned: [...p.planned, ...out] }))
      continue;
    busy.add(slot);
    out.push({
      rule: '3.1',
      kind: 'start_phase',
      issue: id,
      slot,
      plan,
      ...startFlags(issue, s.runs, plan, p.workflows),
    });
  }
  return out;
};

/** Das Issue, wie es mit `backstube.phase: integrate` dastünde: für den Plan der Runde. */
function withIntegrate(issue: Issue): Issue {
  return { ...issue, props: { ...issue.props, 'backstube.phase': INTEGRATE_PHASE.name } };
}

/** Slot-Phasen, die zur Doku-Merge-Schleife gehören (`backstube.md §2.5.5`, Schritt 2). */
const DOCS_LOOP_PHASES = [INTEGRATE_PHASE.name, 'close'];

/**
 * Verlangte das Review in der Doku-Merge-Schleife Änderungen? Das Issue steckt in der Schleife
 * (`inDocsLoop`: der jüngste Merge-Job ist ein Doku-Job, der nicht gemergt hat), und die Phase ist
 * eine Slot-Phase außer `integrate` und `close`, etwa `build` nach »changes«. Die Doku eines Splits
 * oder Abschlusses geht nicht in einen Build: Regel 3.1 hält das Issue an, der Mensch entscheidet.
 */
function docsChangesRequested(
  jobs: readonly MergeJobRow[],
  id: string,
  phase: { name: string; role: string },
): boolean {
  if (phase.role !== 'slot' || DOCS_LOOP_PHASES.includes(phase.name)) return false;
  return inDocsLoop(jobs, id);
}

/** Phasen, in denen `split.json` dem Doku-Job bzw. dem Abschluss gehört, nicht dem Split. */
const NO_SPLIT = ['merge', INTEGRATE_PHASE.name, 'close'];

/** Wartet ein Manifest auf den Split (`backstube.md §2.9.3`, Punkt 3.1)? */
function splitPending(issue: Issue): boolean {
  const view = backstubeView(issue);
  return (
    view.status === 'done' &&
    !NO_SPLIT.includes(view.phase ?? '') &&
    (issue.attachments ?? []).some((a) => a.name === SPLIT_FILE)
  );
}
