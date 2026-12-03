/**
 * Ende eines Auftrags nach `backstube.md §2.3.3`: fertig, hängt oder läuft. Rein, ohne I/O; Regel
 * 2.11 (§2.9.3) plant daraus Abschluss und Meldung.
 */
import { createHash } from 'node:crypto';
import type { Issue } from '../core/schemas.ts';
import { attentionOf } from './attention.ts';
import type { LoopConfig } from './config.ts';
import type { AttentionKind } from './read-model-types.ts';
import { hasSession, roles } from './rules/shared.ts';
import type { LoopSnapshot } from './snapshot.ts';
import { backstubeView } from './workflows.ts';

export type HangKind = Exclude<AttentionKind, 'stalled'> | 'skip' | 'assigned' | 'waiting';

/** Ein hängendes Issue; `reason` ist ein fester englischer Datentext wie bei `attention`. */
export type Hanging = { issue: string; title: string; kind: HangKind; reason: string };

export type OrderEnd =
  | { kind: 'finished' }
  | { kind: 'stuck'; hanging: Hanging[] }
  | { kind: 'running' };

const SETTLED = ['done', 'cancelled', 'rejected'];

const settled = (issue: Issue): boolean => SETTLED.includes(issue.state);

/**
 * Fertig, hängt oder läuft der Auftrag `order`? `touched` sind Issues, für die eine frühere Regel
 * dieses Ticks schon eine Aktion geplant hat: Sie bewegen sich, der Auftrag läuft. Ein Merge-Job
 * auf `gated` wartet auf den Menschen und hält das Hängen nicht auf.
 */
export function orderEnd(
  s: LoopSnapshot,
  cfg: LoopConfig,
  touched: ReadonlySet<string>,
  order: number,
): OrderEnd {
  const scope = s.orderIssues.get(order) ?? [];
  const busy = (id: string) =>
    touched.has(id) ||
    hasSession(s, id) ||
    s.mergeJobs.some(
      (j) => j.issue_id === id && (j.status === 'pending' || j.status === 'running'),
    );
  if (scope.some(busy)) return { kind: 'running' };

  const open = scope.map((id) => s.issues.get(id)).filter((i): i is Issue => !!i && !settled(i));
  if (open.length === 0) return { kind: 'finished' };

  const all = new Map([...s.blockers, ...s.issues]);
  const gates = new Set([...s.gates.values()].map((d) => d.id as string));
  const own = new Set([...roles(cfg), 'backstube']);
  const hanging = new Map<string, Hanging>();
  const rest: Issue[] = [];
  for (const issue of open) {
    const direct = directReason(issue, all, gates, own);
    if (direct === undefined) rest.push(issue);
    else hanging.set(issue.id as string, direct);
  }

  // Wer nur auf Hängendes wartet, hängt mit; bis sich nichts mehr ändert.
  const inScope = new Set(scope);
  const ordered = new Set([...s.orderIssues.values()].flat());
  const stalls = (target: Issue): boolean => {
    const id = target.id as string;
    if (inScope.has(id)) return hanging.has(id);
    return !ordered.has(id) && !own.has(target.assignee ?? '');
  };
  let changed = true;
  while (changed) {
    changed = false;
    for (const issue of rest) {
      const id = issue.id as string;
      if (hanging.has(id)) continue;
      const targets = waitsOn(issue, all);
      if (targets.length === 0 || !targets.every(stalls)) continue;
      const ids = targets.map((t) => t.id as string);
      hanging.set(id, {
        issue: id,
        title: issue.title,
        kind: 'waiting',
        reason: `Waiting for ${ids.join(', ')}`,
      });
      changed = true;
    }
  }

  if (hanging.size < open.length) return { kind: 'running' };
  return { kind: 'stuck', hanging: open.map((i) => hanging.get(i.id as string) as Hanging) };
}

/** Der erste Grund, aus dem ein Issue selbst auf den Menschen wartet oder ihm gehört. */
function directReason(
  issue: Issue,
  all: Map<string, Issue>,
  gates: ReadonlySet<string>,
  own: ReadonlySet<string>,
): Hanging | undefined {
  const id = issue.id as string;
  const title = issue.title;
  // `stalled` mit Restbudget startet Regel 3.1 neu; ohne Restbudget ist das Issue eskaliert.
  const first = attentionOf(issue, all, gates).find((a) => a.kind !== 'stalled');
  if (first !== undefined) {
    return { issue: id, title, kind: first.kind as HangKind, reason: first.reason };
  }
  if (backstubeView(issue).skip) {
    return { issue: id, title, kind: 'skip', reason: 'Skipped by backstube.skip' };
  }
  if (issue.assignee !== undefined && !own.has(issue.assignee)) {
    return { issue: id, title, kind: 'assigned', reason: `Assigned to ${issue.assignee}` };
  }
  return undefined;
}

/** Offene Ziele aus `depends_on` und `blocked_by` (ohne Entscheidungen), soweit bekannt. */
function waitsOn(issue: Issue, all: Map<string, Issue>): Issue[] {
  const ids = [...(issue.depends_on ?? []), ...(issue.blocked_by ?? [])];
  return [...new Set(ids)]
    .map((id) => all.get(id))
    .filter((t): t is Issue => !!t && !settled(t) && t.props?.kind !== 'decision');
}

/** Hash der gemeldeten Menge (`kv` `stuck_seen:<order>`): sha256 über die sortierten IDs. */
export function hangingHash(hanging: readonly Hanging[]): string {
  const ids = hanging.map((h) => h.issue).sort();
  return createHash('sha256').update(ids.join('\n')).digest('hex');
}
