/**
 * `attention` eines Issues (`backstube.md §2.14`): worauf es beim Menschen wartet. Das Lesemodell
 * zeigt es, und das Ende eines Auftrags (§2.3.3) nennt daraus die Gründe eines hängenden Issues.
 */
import type { Issue } from '../core/schemas.ts';
import { isMergeApproval } from './merge/gates.ts';
import type { LoopState } from './read-model-types.ts';
import { isSplitApproval } from './split.ts';
import { backstubeView } from './workflows.ts';

const SETTLED = ['done', 'cancelled', 'rejected'];

const settled = (issue: Issue): boolean => SETTLED.includes(issue.state);

/** `attention` eines Issues im Umfang; `reason` ist ein fester englischer Datentext, nicht lokalisiert. */
export function attentionOf(
  issue: Issue,
  all: Map<string, Issue>,
  gates: ReadonlySet<string>,
  /** Die Anfragen, an denen die Phase an der Allowlist hängt (`heldAtAllowlist`), sonst nichts. */
  allowlist?: readonly string[],
): LoopState['attention'] {
  const id = issue.id as string;
  const out: LoopState['attention'] = [];
  for (const blockerId of issue.blocked_by ?? []) {
    const blocker = all.get(blockerId);
    if (blocker === undefined || settled(blocker) || blocker.props?.kind !== 'decision') continue;
    // Freigabe für einen Merge (`backstube.md §2.6.5`): `merge_gate:<job>` nennt die Entscheidung;
    // zwischen Batch und Eintrag in `kv` erkennt man sie an Titel und `backstube.asked_by`.
    if (gates.has(blockerId) || isMergeApproval(blocker, id)) {
      out.push({
        issue: id,
        kind: 'merge_approval',
        reason: `Waiting for merge approval ${blockerId}`,
        decision: blockerId,
      });
      continue;
    }
    // Die Freigabe des Plansatzes (§2.5.5) ist eine Entscheidung wie jede Rückfrage.
    if (isSplitApproval(blocker, id)) {
      out.push({
        issue: id,
        kind: 'decision',
        reason: `Waiting for split approval ${blockerId}`,
        decision: blockerId,
      });
      continue;
    }
    // Eine Eskalation erkennt man am Fehlen von `backstube.asked_by` (§2.7.4).
    const escalated =
      blocker.creator === 'backstube' && blocker.props?.['backstube.asked_by'] === undefined;
    out.push(
      escalated
        ? {
            issue: id,
            kind: 'escalated',
            reason: `Waiting for decision ${blockerId} from the Backstube`,
            decision: blockerId,
          }
        : {
            issue: id,
            kind: 'decision',
            reason: `Waiting for decision ${blockerId}`,
            decision: blockerId,
          },
    );
  }
  if (allowlist !== undefined && allowlist.length > 0) {
    out.push({
      issue: id,
      kind: 'allowlist',
      reason: `Rejected by the allowlist: ${allowlist.join(', ')}`,
      commands: [...allowlist],
    });
  }
  if (backstubeView(issue).status === 'stalled') {
    out.push({ issue: id, kind: 'stalled', reason: 'The phase stalled' });
  }
  if (issue.state === 'on_hold') out.push({ issue: id, kind: 'on_hold', reason: 'On hold' });
  return out;
}
