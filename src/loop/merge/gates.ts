import { matchesGlob } from 'node:path';
import type { Issue } from '../../core/schemas.ts';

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
