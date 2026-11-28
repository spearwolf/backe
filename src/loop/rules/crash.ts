import type { Action, Rule } from '../actions.ts';
import { backstubeView } from '../workflows.ts';
import { hasSession, heldCandidates, lastRun, staleRun } from './shared.ts';

const SETTLED = ['done', 'failed', 'waiting'];

/**
 * Regel 2.3 aus `backstube.md §2.9.3`: Absturz. Ein gehaltenes Issue steht auf `running`, aber
 * keine Session lebt. Zeigt die Arbeitskopie des Slots schon einen Abschluss, fehlt nur dessen
 * Sync; sonst `attempts + 1`. Den Neustart erledigt Regel 3.1. Runs früherer Instanzen gehören
 * Regel 2.8.
 */
export const crash: Rule = (s, p) => {
  const out: Action[] = [];
  for (const [id, issue] of heldCandidates(s, p)) {
    const view = backstubeView(issue);
    if (view.status !== 'running' || hasSession(s, id) || staleRun(s, id)) continue;
    const seen = s.slotViews.get(id);
    const seenStatus = seen === undefined ? undefined : backstubeView(seen).status;
    if (seenStatus !== undefined && SETTLED.includes(seenStatus)) {
      out.push({ rule: '2.3', kind: 'sync_slot', issue: id, slot: issue.assignee as string });
      continue;
    }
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
