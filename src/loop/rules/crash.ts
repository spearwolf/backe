import type { Action, Rule } from '../actions.ts';
import { backstubeView } from '../workflows.ts';
import {
  hasSession,
  heldCandidates,
  lastRun,
  restartableRun,
  settledInView,
  viewIdentity,
} from './shared.ts';

/**
 * Regel 2.3 aus `backstube.md §2.9.3`: Absturz. Ein gehaltenes Issue steht auf `running`, aber
 * keine Session lebt. Zeigt die Arbeitskopie der Identität des jüngsten Runs (bei Review-Phasen
 * der Reviewer) schon einen Abschluss, fehlt nur dessen Sync, auch bei einem Run einer früheren
 * Instanz; sonst `attempts + 1`. Den Neustart erledigt Regel 3.1. Übrige Runs früherer Instanzen,
 * nie gespawnte Runs ohne Handle und Runs, die Regel 2.1 beendet hat, gehören Regel 2.8.
 */
export const crash: Rule = (s, p) => {
  const out: Action[] = [];
  for (const [id, issue] of heldCandidates(s, p)) {
    const view = backstubeView(issue);
    if (view.status !== 'running' || hasSession(s, id)) continue;
    if (settledInView(s, id)) {
      const slot = viewIdentity(s.runs, issue, p.cfg) as string;
      out.push({ rule: '2.3', kind: 'sync_slot', issue: id, slot });
      continue;
    }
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
