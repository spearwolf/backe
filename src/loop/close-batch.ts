/**
 * Abschluss eines aufgeteilten Issues (`backstube.md §2.5.5`, Punkt 5): die Teile mit ihrem
 * Merge-Commit und die Operationen, die das Issue nach `done` bringen. Regel 2.6 ohne Proposal-Bezug
 * (`close_issue`) und der Abschluss-Batch eines Doku-Jobs nach `close` teilen sie.
 */
import type { Issue } from '../core/schemas.ts';
import { isSettled, type State } from '../core/state.ts';
import type { Operation, OpOf } from '../ops/operation.ts';
import type { BacklogSnapshot } from '../store/snapshot.ts';
import { type ClosePart, closeComment } from './backlog-texts.ts';
import { editProps } from './backlog-writes.ts';
import { mainRepoRef } from './issue-view.ts';

/** Der Merge-Commit eines Teils: der Eintrag in `repos` `<repo>@<sha>`, sofern `<sha>` ein Commit ist. */
export function closePartOf(part: Issue): ClosePart {
  // `issue.link` schreibt den Commit in den `repos`-Eintrag desselben Namens, nicht nach `backstube.repo`.
  const repo = mainRepoRef(part)?.split('@')[0];
  const entry = (part.repos ?? []).find((r) => r.split('@')[0] === repo);
  const sha = entry?.includes('@') === true ? entry.slice(entry.indexOf('@') + 1) : undefined;
  const merged = sha !== undefined && /^[0-9a-f]{7,64}$/.test(sha);
  return {
    id: part.id as string,
    title: part.title,
    ...(merged ? { repo: repo as string, sha } : {}),
  };
}

/** Die Sub-Issues von `id` im Snapshot. */
export function childrenIn(snapshot: BacklogSnapshot, id: string): Issue[] {
  return [...snapshot.issues.values()].map((s) => s.data).filter((i) => i.parent === id);
}

/**
 * Was den Abschluss von `id` aufhält, über alle Sub-Issues im ganzen Backlog, nicht nur die im
 * Umfang des Auftrags (`backstube.md §2.5.5`, Punkt 5): ein offener Teil (`open`), sonst ein Teil
 * auf `cancelled` oder `rejected` (`stopped`); jeweils der mit der kleinsten ID.
 */
export function closeBlocker(
  snapshot: BacklogSnapshot,
  id: string,
): { open: Issue } | { stopped: Issue } | undefined {
  const parts = childrenIn(snapshot, id).sort((x, y) => x.id.localeCompare(y.id));
  const open = parts.find((part) => !isSettled(part.state));
  if (open !== undefined) return { open };
  const stopped = parts.find((part) => part.state === 'cancelled' || part.state === 'rejected');
  return stopped === undefined ? undefined : { stopped };
}

/** Die Teile von `id` für `closeComment`, nach ID sortiert. */
export function closeParts(snapshot: BacklogSnapshot, id: string): ClosePart[] {
  return childrenIn(snapshot, id)
    .map(closePartOf)
    .sort((x, y) => x.id.localeCompare(y.id));
}

/**
 * Kommentar mit jedem Teil und seinem Merge-Commit (ohne Teile keiner), `backstube.phase` und
 * `backstube.status` entfernt, `done`. Im strikten Modus (`workflow.strict`) geht der Move über
 * `review` im selben Batch (`backstube.md §2.5.2`), außer das Issue steht schon dort.
 */
export function closeOps(issue: Issue, parts: readonly ClosePart[], strict: boolean): Operation[] {
  const move = (from: State, to: State): OpOf<'issue.move'> => ({
    op: 'issue.move',
    id: issue.id,
    from,
    to,
  });
  const via = strict && issue.state !== 'review' ? [move(issue.state, 'review')] : [];
  const comment: Operation[] =
    parts.length === 0 ? [] : [{ op: 'comment.add', id: issue.id, body: closeComment(parts) }];
  return [
    ...comment,
    ...editProps(issue, { 'backstube.phase': null, 'backstube.status': null }),
    ...via,
    move(via.length === 0 ? issue.state : 'review', 'done'),
  ];
}
