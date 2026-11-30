import { matchesGlob } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Issue } from '../../core/schemas.ts';
import { mergeApprovalTitle } from '../backlog-texts.ts';
import { kvGet, kvKeys } from '../db/tables.ts';

/** Schlüsselpräfix in `kv`: `merge_gate:<job>` → Entscheidungs-ID (`backstube.md §2.6.5`). */
export const MERGE_GATE_PREFIX = 'merge_gate:';

export type Approval = 'none' | 'pending' | 'approved' | 'declined';

/** Pfade (repo-relativ, mit `/`), die mindestens ein Muster aus `gates.paths` treffen. */
export function gatedPaths(paths: readonly string[], patterns: readonly string[]): string[] {
  if (patterns.length === 0) return [];
  return paths.filter((p) => patterns.some((g) => matchesGlob(p, g)));
}

const SETTLED = new Set(['done', 'cancelled', 'rejected']);

/** Stand der Freigabe-Entscheidung: nur `done` mit `decision.chosen: merge` gibt frei. */
export function approvalOf(decision: Issue | undefined): Approval {
  if (!decision) return 'none';
  if (!SETTLED.has(decision.state)) return 'pending';
  return decision.state === 'done' && decision.props?.['decision.chosen'] === 'merge'
    ? 'approved'
    : 'declined';
}

/**
 * Ist `decision` die Frage »Mergen?« von `issueId` (`backstube.md §2.6.5`): `kind: decision`,
 * `backstube.asked_by: <issue>` und der Titel `mergeApprovalTitle`. Ob sie noch offen ist, sagt
 * `approvalOf`.
 */
export function isMergeApproval(decision: Issue, issueId: string): boolean {
  return (
    decision.props?.kind === 'decision' &&
    decision.props['backstube.asked_by'] === issueId &&
    decision.title === mergeApprovalTitle(issueId)
  );
}

/** Job-ID → Entscheidungs-ID aus `kv` `merge_gate:<job>`; Schlüssel ohne ganze Zahl zählen nicht. */
export function readMergeGates(db: DatabaseSync): Map<number, string> {
  const gates = new Map<number, string>();
  for (const key of kvKeys(db, MERGE_GATE_PREFIX)) {
    const job = Number(key.slice(MERGE_GATE_PREFIX.length));
    const decision = kvGet(db, key);
    if (Number.isInteger(job) && decision !== undefined) gates.set(job, decision);
  }
  return gates;
}
