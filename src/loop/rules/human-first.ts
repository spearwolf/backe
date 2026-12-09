import type { Issue } from '../../core/schemas.ts';
import type { Action, Rule } from '../actions.ts';
import type { LoopConfig } from '../config.ts';
import type { RunRow } from '../db/tables.ts';
import { backstubeView } from '../workflows.ts';
import { isAsking } from './shared.ts';
import { isTriageRun } from './triage.ts';

const STOPPED = ['on_hold', 'cancelled', 'rejected'];

/**
 * States, in denen ein laufender Revert-Job weiterläuft: `done`, solange er läuft, und `on_hold`
 * nach seinem eigenen Reopen-Batch (`backstube.md §2.6.5`, »Rückgängig«). Jeder andere heißt, der
 * Mensch hat das Issue geöffnet (oder danach abgebrochen); dann bricht der Job ab.
 */
const REVERT_RUNNING = ['done', 'on_hold'];

/** Phasen-Status, deren tote Runs Regel 2.2 mit diesem Status schließt (samt Fehlversuch). */
const SETTLED = ['done', 'failed', 'waiting'];

/** Phase der Rückfrage-Sessions; sie läuft neben `backstube.phase`, nicht an deren Stelle. */
const ASK = 'ask';

/**
 * Hat der Mensch dem Issue den Run entzogen? Ein Slot-Run gehört zum Assignee; ein Run des
 * Reviewers braucht nur, dass weiterhin ein Slot das Issue hält. Steht `backstube.status` auf
 * `running` und `backstube.phase` auf einer anderen Phase als der des Runs, hat der Mensch die
 * Phase umgesetzt; eine Rückfrage-Session (`ask`) ist keine Phase des Workflows.
 */
function overruled(issue: Issue, run: RunRow, cfg: LoopConfig): boolean {
  const view = backstubeView(issue);
  if (STOPPED.includes(issue.state) || view.skip) return true;
  const assignee = issue.assignee;
  if (assignee === undefined || !cfg.slots.includes(assignee)) return true;
  const phaseMoved = view.phase !== undefined && view.phase !== run.phase && run.phase !== ASK;
  if (view.status === 'running' && phaseMoved) return true;
  return cfg.slots.includes(run.slot) && run.slot !== assignee;
}

/**
 * Regel 2.1 aus `backstube.md §2.9.3`: Mensch hat Vorrang. Ein Run auf `running`, dessen Issue
 * angehalten, abgebrochen, abgelehnt oder per `backstube.skip` ausgenommen ist, keinem Slot mehr
 * gehört, auf eine andere Phase gesetzt wurde oder nicht mehr im Snapshot steht, endet als
 * `killed`: eine lebende Session per `kill`, ein toter Run per `close_run`. Einen toten Run, dessen
 * Phase schon abgeschlossen ist, schließt Regel 2.2 mit dem gemeldeten Status. Ein Run mit offener
 * Rückfrage eines Issues, das noch im Snapshot steht, parkt stattdessen (`park`, `human`); ein
 * `resume` des Menschen setzt ihn fort (`rueckfragen.md §2.4`).
 *
 * Ein laufender Merge-Job eines solchen Issues (angehalten, abgebrochen, abgelehnt, `skip` oder
 * weg) wird vor dem Veröffentlichen abgebrochen (`abort_job`); der Runner stellt ihn selbst
 * zurück auf `pending`. Ein Revert-Job bricht ab, sobald sein Issue weder `done` (sein Normalfall)
 * noch `on_hold` (sein eigener Reopen-Batch) ist, `skip` trägt oder fehlt (`REVERT_RUNNING`); ein
 * Job ohne lebenden Strang ist Sache von Regel 2.9.
 */
export const humanFirst: Rule = (s, p) => {
  const out: Action[] = [];
  for (const j of s.mergeJobs) {
    if (j.status !== 'running' || !s.activeJobs.has(j.id) || p.touched.has(j.issue_id)) continue;
    const issue = s.issues.get(j.issue_id);
    const stopped = (state: string) =>
      j.kind === 'revert' ? !REVERT_RUNNING.includes(state) : STOPPED.includes(state);
    if (issue !== undefined && !stopped(issue.state) && !backstubeView(issue).skip) continue;
    out.push({ rule: '2.1', kind: 'abort_job', job: j.id, issue: j.issue_id });
  }
  for (const r of s.runs) {
    // Triage-Runs beendet `triageRuns`: Ihre Frage gehört keinem Slot.
    if (r.status !== 'running' || p.touched.has(r.issue_id) || isTriageRun(r, p.cfg)) continue;
    const issue = s.issues.get(r.issue_id);
    if (issue !== undefined && !overruled(issue, r, p.cfg)) continue;
    const live = r.handle !== null && s.live.has(r.id) ? r.handle : undefined;
    // Eine offene Rückfrage parkt, statt verworfen zu werden (`rueckfragen.md §2.4`).
    if (issue !== undefined && isAsking(r)) {
      const handle = live === undefined ? {} : { handle: live };
      out.push({
        rule: '2.1',
        kind: 'park',
        issue: r.issue_id,
        run: r.id,
        ...handle,
        reason: 'human',
      });
      continue;
    }
    const base = { rule: '2.1', issue: r.issue_id, run: r.id, runStatus: 'killed' } as const;
    if (live !== undefined) {
      out.push({ ...base, kind: 'kill', handle: live });
      continue;
    }
    const status = issue === undefined ? undefined : backstubeView(issue).status;
    if (status === undefined || !SETTLED.includes(status)) out.push({ ...base, kind: 'close_run' });
  }
  return out;
};
