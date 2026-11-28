import type { Issue } from '../../core/schemas.ts';
import type { Action, Rule } from '../actions.ts';
import type { LoopConfig } from '../config.ts';
import type { RunRow } from '../db/tables.ts';
import { backstubeView } from '../workflows.ts';
import { sessions } from './shared.ts';

const STOPPED = ['on_hold', 'cancelled', 'rejected'];

/**
 * Hat der Mensch dem Issue die Session entzogen? Ein Slot-Run gehört zum Assignee; ein Run des
 * Reviewers braucht nur, dass weiterhin ein Slot das Issue hält.
 */
function overruled(issue: Issue, run: RunRow, cfg: LoopConfig): boolean {
  if (STOPPED.includes(issue.state) || backstubeView(issue).skip) return true;
  const assignee = issue.assignee;
  if (assignee === undefined || !cfg.slots.includes(assignee)) return true;
  return cfg.slots.includes(run.slot) && run.slot !== assignee;
}

/**
 * Regel 2.1 aus `backstube.md §2.9.3`: Mensch hat Vorrang. Eine Session, deren Issue angehalten,
 * abgebrochen, abgelehnt oder per `backstube.skip` ausgenommen ist, die keinem Slot mehr gehört
 * oder deren Issue nicht mehr im Snapshot steht, wird beendet.
 */
export const humanFirst: Rule = (s, p) => {
  const out: Action[] = [];
  for (const r of sessions(s)) {
    if (p.touched.has(r.issue_id)) continue;
    const issue = s.issues.get(r.issue_id);
    if (issue !== undefined && !overruled(issue, r, p.cfg)) continue;
    out.push({
      rule: '2.1',
      kind: 'kill',
      issue: r.issue_id,
      run: r.id,
      handle: r.handle,
      runStatus: 'killed',
    });
  }
  return out;
};
