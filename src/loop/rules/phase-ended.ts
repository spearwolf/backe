import type { Action, Rule } from '../actions.ts';
import { backstubeView } from '../workflows.ts';
import { sessions } from './shared.ts';

/**
 * Regel 2.2 aus `backstube.md §2.9.3`: Phase beendet. Steht `backstube.status` auf `done`,
 * `failed` oder `waiting` und lebt die Session noch, wird sie mit diesem Status beendet.
 */
export const phaseEnded: Rule = (s, p) => {
  const out: Action[] = [];
  for (const r of sessions(s)) {
    if (p.touched.has(r.issue_id)) continue;
    const issue = s.issues.get(r.issue_id);
    const status = issue === undefined ? undefined : backstubeView(issue).status;
    if (status !== 'done' && status !== 'failed' && status !== 'waiting') continue;
    out.push({
      rule: '2.2',
      kind: 'kill',
      issue: r.issue_id,
      run: r.id,
      handle: r.handle,
      runStatus: status,
    });
  }
  return out;
};
