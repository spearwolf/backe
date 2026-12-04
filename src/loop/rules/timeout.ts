import type { Action, Rule } from '../actions.ts';
import { backstubeView } from '../workflows.ts';
import { orderOf, sessions } from './shared.ts';
import { isTriageRun } from './triage.ts';

const MINUTE_MS = 60_000;

/**
 * Regel 2.7 aus `backstube.md §2.9.3`: Timeout. Eine Session, die seit `phase_timeout_min` läuft,
 * wird beendet, `attempts + 1`.
 */
export const timeout: Rule = (s, p) => {
  const out: Action[] = [];
  const limit = p.cfg.limits.phase_timeout_min * MINUTE_MS;
  for (const r of sessions(s)) {
    // Den Timeout einer Triage-Session bucht `triageRuns` an ihrem Bündel.
    if (p.touched.has(r.issue_id) || isTriageRun(r, p.cfg)) continue;
    const issue = s.issues.get(r.issue_id);
    if (issue === undefined) continue;
    if (Date.parse(r.started_at) + limit > p.now.getTime()) continue;
    const order = orderOf(s, r.issue_id)?.id;
    out.push({
      rule: '2.7',
      kind: 'stall',
      issue: r.issue_id,
      run: r.id,
      handle: r.handle,
      attempts: backstubeView(issue).attempts + 1,
      ...(order === undefined ? {} : { order }),
    });
  }
  return out;
};
