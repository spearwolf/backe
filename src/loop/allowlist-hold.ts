/**
 * An der Allowlist hängen (`backstube.md §2.11.2`): Eine Phase endete mit `failed`, und die
 * Allowlist hat in ihrem Lauf Anfragen abgelehnt, weil sie nicht auf der Liste standen. Das ist
 * kein Fehlversuch und keine Eskalation; das Issue wartet, bis die Allowlist, mit der die Phase
 * jetzt starten würde, alle diese Anfragen erlaubt. Snapshot, Regeln, Lesemodell und Auftragsende
 * fragen dieselbe Funktion.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { Issue } from '../core/schemas.ts';
import type { PlanContext } from './actions.ts';
import type { LoopConfig, WorkflowDef } from './config.ts';
import type { OrderRow, RunRow } from './db/tables.ts';
import { lastRun, orderOf, repoOf } from './rules/shared.ts';
import { decide, type PermissionView } from './runtime/allow.ts';
import { allowFor } from './session.ts';
import type { LoopSnapshot } from './snapshot.ts';
import { backstubeView, resolveStart } from './workflows.ts';

/** Eine abgelehnte Anfrage aus dem Journal: `view` und Grund aus `decide`. */
export type Denial = { view: PermissionView; reason: string };

/** Run-ID → ihre Ablehnungen mit Grund `not_listed`, aus den Journal-Einträgen der Runtime. */
export function listedDenials(db: DatabaseSync): Map<string, Denial[]> {
  const rows = db
    .prepare(
      "SELECT run_id, payload_json FROM step_events WHERE rule = 'runtime' AND action = 'permission' AND status = 'skipped' AND run_id IS NOT NULL ORDER BY id",
    )
    .all() as { run_id: string; payload_json: string | null }[];
  const out = new Map<string, Denial[]>();
  for (const row of rows) {
    const denial = parseDenial(row.payload_json);
    if (denial?.reason !== 'not_listed') continue;
    out.set(row.run_id, [...(out.get(row.run_id) ?? []), denial]);
  }
  return out;
}

function parseDenial(json: string | null): Denial | undefined {
  try {
    const value = JSON.parse(json ?? 'null') as Partial<Denial> | null;
    if (typeof value?.view?.kind !== 'string' || typeof value.reason !== 'string') return undefined;
    return { view: value.view, reason: value.reason };
  } catch {
    return undefined;
  }
}

/**
 * Die Anfragen, an denen die Phase hängt, als Kommando oder Art, ohne Doppelte; `undefined`, wenn
 * das Issue nicht an der Allowlist hängt. `run` ist der jüngste Lauf des Issues.
 */
export function allowlistHold(i: {
  issue: Issue;
  run: RunRow | undefined;
  denials: ReadonlyMap<string, readonly Denial[]>;
  cfg: LoopConfig;
  workflows: Map<string, WorkflowDef>;
  order: OrderRow | undefined;
}): string[] | undefined {
  if (backstubeView(i.issue).status !== 'failed' || i.run === undefined) return undefined;
  const denials = (i.denials.get(i.run.id) ?? []).filter((d) => d.reason === 'not_listed');
  if (denials.length === 0) return undefined;
  const plan = resolveStart(i.issue, i.order, i.cfg, i.workflows);
  if ('hold' in plan || 'reset' in plan) return undefined;
  const repo = repoOf(i.issue, i.order, i.cfg, i.workflows);
  const mode = repo === undefined ? 'scratch' : (i.workflows.get(plan.workflow)?.cwd ?? 'worktree');
  const allow = allowFor(i.cfg, plan.harness, repo, mode);
  const still = denials.filter(
    (d) => !decide(d.view, { allow, cwd: i.run?.cwd ?? '', addDirs: [], mode }).allow,
  );
  if (still.length === 0) return undefined;
  return [...new Set(still.map((d) => d.view.command ?? d.view.kind))];
}

/** Hat die Allowlist im Lauf `run` eine Anfrage abgelehnt, weil sie nicht auf der Liste stand? */
export function hitAllowlist(s: Pick<LoopSnapshot, 'denials'>, run: string): boolean {
  return (s.denials.get(run) ?? []).some((d) => d.reason === 'not_listed');
}

/** `allowlistHold` für ein Issue des Snapshots mit seinem jüngsten Lauf und seinem Auftrag. */
export function heldAtAllowlist(
  s: LoopSnapshot,
  issue: Issue,
  p: Pick<PlanContext, 'cfg' | 'workflows'>,
): string[] | undefined {
  const id = issue.id as string;
  return allowlistHold({
    issue,
    run: lastRun(s, id),
    denials: s.denials,
    cfg: p.cfg,
    workflows: p.workflows,
    order: orderOf(s, id),
  });
}
