import type { Action, Rule } from '../actions.ts';
import { backstubeView } from '../workflows.ts';
import { hasSession, heldCandidates, lastRun, restartableRun } from './shared.ts';

/**
 * Regel 2.3 aus `backstube.md §2.9.3`: Absturz. Ein gehaltenes Issue steht auf `running`, aber
 * keine Session lebt → `attempts + 1`. Den Neustart erledigt Regel 3.1. Übrige Runs früherer
 * Instanzen, nie gespawnte Runs ohne Handle und Runs, die Regel 2.1 beendet hat, gehören Regel 2.8.
 */
export const crash: Rule = (s, p) => {
  const out: Action[] = [];
  for (const [id, issue] of heldCandidates(s, p)) {
    const view = backstubeView(issue);
    if (view.status !== 'running' || hasSession(s, id)) continue;
    if (restartableRun(s, id)) continue;
    const last = lastRun(s, id);
    out.push({
      rule: '2.3',
      kind: 'book_crash',
      issue: id,
      ...(last?.status === 'running' ? { run: last.id } : {}),
      attempts: view.attempts + 1,
    });
  }
  return out;
};
