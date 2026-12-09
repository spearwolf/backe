/**
 * `attention` eines Issues (`backstube.md §2.14`): worauf es beim Menschen wartet. Das Lesemodell
 * zeigt es, und das Ende eines Auftrags (§2.3.3) nennt daraus die Gründe eines hängenden Issues.
 */
import type { Issue } from '../core/schemas.ts';
import type { LoopConfig } from './config.ts';
import { isDecision } from './decision-read.ts';
import type { LoopState } from './read-model-types.ts';
import { openAtTriage } from './rules/triage.ts';
import { isSplitApproval } from './split.ts';
import { backstubeView } from './workflows.ts';

const SETTLED = ['done', 'cancelled', 'rejected'];

const settled = (issue: Issue): boolean => SETTLED.includes(issue.state);

/**
 * Eine Eskalation der Backstube (§2.7.4): von ihr angelegt, ohne `backstube.asked_by` (Rückfragen
 * und Split-Freigaben) und ohne `backstube.proposal` (Proposal-Freigaben, §2.5.7). Sie meldet
 * sich als `escalated`; alle anderen Entscheidungen als `question` (Regel 2.12).
 */
export function isEscalation(decision: Issue): boolean {
  return (
    decision.creator === 'backstube' &&
    decision.props?.['backstube.asked_by'] === undefined &&
    decision.props?.['backstube.proposal'] === undefined
  );
}

/**
 * Vetierte Entscheidungen, auf die ihr fragendes Issue nicht wartet (`backstube.md §2.10.3`): Es
 * ist erledigt oder angehalten, und ohne diesen Eintrag stünde die offene Entscheidung nirgends.
 * Sie stehen am fragenden Issue, auch außerhalb des Umfangs eines Auftrags.
 */
export function vetoedAttention(all: Map<string, Issue>): LoopState['attention'] {
  const out: LoopState['attention'] = [];
  for (const [id, d] of all) {
    const by = d.props?.['backstube.asked_by'];
    if (typeof by !== 'string' || d.props?.['backstube.vetoed'] !== true) continue;
    if (!isDecision(d) || settled(d)) continue;
    if (all.get(by)?.blocked_by?.includes(id) === true) continue;
    out.push({
      issue: by,
      kind: 'decision',
      reason: `Waiting for vetoed decision ${id}`,
      decision: id,
      decision_title: d.title,
    });
  }
  return out;
}

/**
 * Eine offene Entscheidung, auf die der Mensch antworten soll: nicht eine Frage, die noch offen an
 * der Triage steht (rueckfragen.md §2.11.4); auf die wartet das Issue wie auf jedes andere Ziel.
 */
export function waitsForHuman(d: Issue, cfg: Pick<LoopConfig, 'triage'>): boolean {
  return isDecision(d) && !settled(d) && !openAtTriage(d, cfg);
}

/** `attention` eines Issues im Umfang; `reason` ist ein fester englischer Datentext, nicht lokalisiert. */
export function attentionOf(
  issue: Issue,
  all: Map<string, Issue>,
  cfg: Pick<LoopConfig, 'triage'>,
  /** Die Anfragen, an denen die Phase an der Allowlist hängt (`heldAtAllowlist`), sonst nichts. */
  allowlist?: readonly string[],
): LoopState['attention'] {
  const id = issue.id as string;
  const out: LoopState['attention'] = [];
  for (const blockerId of issue.blocked_by ?? []) {
    const blocker = all.get(blockerId);
    if (blocker === undefined || !waitsForHuman(blocker, cfg)) continue;
    // Die Freigabe des Plansatzes (§2.5.5) ist eine Entscheidung wie jede Rückfrage.
    if (isSplitApproval(blocker, id)) {
      out.push({
        issue: id,
        kind: 'decision',
        reason: `Waiting for split approval ${blockerId}`,
        decision: blockerId,
        decision_title: blocker.title,
      });
      continue;
    }
    if (blocker.props?.['backstube.proposal'] !== undefined) {
      out.push({
        issue: id,
        kind: 'decision',
        reason: `Waiting for proposal approval ${blockerId}`,
        decision: blockerId,
        decision_title: blocker.title,
      });
      continue;
    }
    out.push(
      isEscalation(blocker)
        ? {
            issue: id,
            kind: 'escalated',
            reason: `Waiting for decision ${blockerId} from the Backstube`,
            decision: blockerId,
            decision_title: blocker.title,
          }
        : {
            issue: id,
            kind: 'decision',
            reason: `Waiting for decision ${blockerId}`,
            decision: blockerId,
            decision_title: blocker.title,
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
