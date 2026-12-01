/**
 * Split-Manifest und die Operationen des Split-Batches (`backstube.md §2.5.5`). Rein bis auf
 * `plansInBranch`; die Engine verdrahtet sie später.
 */
import { z } from 'zod';
import type { Issue, PropValue } from '../core/schemas.ts';
import { git } from '../git/exec.ts';
import type { Operation } from '../ops/operation.ts';
import { splitComment } from './backlog-texts.ts';
import { editProps, type Props } from './backlog-writes.ts';
import { mainRepoRef } from './issue-view.ts';

/** Name des Manifest-Anhangs am Issue. */
export const SPLIT_FILE = 'split.json';

export type SplitPart = {
  key: string;
  title: string;
  plan?: string;
  body?: string;
  depends_on: string[];
  repo?: string;
  workflow?: string;
};

/** Ein Manifest mit genau einem Teil ist kein Split (`parts.length === 1`); der Aufrufer entscheidet. */
export type Manifest = { source: 'plans' | 'intake'; parts: SplitPart[] };

const PartSchema = z.strictObject({
  key: z.string().min(1),
  title: z.string().min(1),
  plan: z.string().min(1).optional(),
  body: z.string().min(1).optional(),
  depends_on: z.array(z.string()).optional(),
  repo: z.string().min(1).optional(),
  workflow: z.string().min(1).optional(),
});

const ManifestSchema = z.strictObject({
  source: z.enum(['plans', 'intake']),
  parts: z.array(PartSchema).min(1),
});

function hasCycle(parts: readonly SplitPart[]): string | undefined {
  const deps = new Map(parts.map((p) => [p.key, p.depends_on]));
  const state = new Map<string, 'open' | 'done'>();
  const visit = (key: string): string | undefined => {
    if (state.get(key) === 'done') return undefined;
    if (state.get(key) === 'open') return key;
    state.set(key, 'open');
    for (const next of deps.get(key) ?? []) {
      const hit = visit(next);
      if (hit !== undefined) return hit;
    }
    state.set(key, 'done');
    return undefined;
  };
  for (const p of parts) {
    const hit = visit(p.key);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

/** Prüft das Manifest vor jedem Write; `invalid` ist der Kommentartext (englisch). */
export function parseManifest(
  json: unknown,
  limits: { split_parts: number },
): Manifest | { invalid: string } {
  const parsed = ManifestSchema.safeParse(json);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const at = first?.path.length ? ` at ${first.path.join('.')}` : '';
    return {
      invalid: `The manifest ${SPLIT_FILE} is malformed${at}: ${first?.message ?? 'invalid'}`,
    };
  }
  const { source } = parsed.data;
  const parts: SplitPart[] = parsed.data.parts.map((p) => ({
    ...p,
    depends_on: p.depends_on ?? [],
  }));
  if (parts.length > limits.split_parts) {
    return {
      invalid: `The manifest has ${parts.length} parts; at most ${limits.split_parts} are allowed (limits.split_parts)`,
    };
  }
  const keys = new Set<string>();
  for (const p of parts) {
    if (keys.has(p.key)) return { invalid: `Duplicate key '${p.key}' in the manifest` };
    keys.add(p.key);
  }
  for (const p of parts) {
    if (source === 'plans' && p.plan === undefined) {
      return { invalid: `Part '${p.key}' has no plan; every part of source 'plans' needs one` };
    }
    if (source === 'intake' && p.body === undefined) {
      return { invalid: `Part '${p.key}' has no body; every part of source 'intake' needs one` };
    }
    for (const d of p.depends_on) {
      if (!keys.has(d)) return { invalid: `Part '${p.key}' depends on unknown key '${d}'` };
    }
  }
  const cyclic = hasCycle(parts);
  if (cyclic !== undefined) return { invalid: `The dependencies form a cycle through '${cyclic}'` };
  if (source === 'plans' && parts.every((p) => p.depends_on.length === 0)) {
    parts.forEach((p, i) => {
      const before = parts[i - 1];
      if (before !== undefined) p.depends_on = [before.key];
    });
  }
  return { source, parts };
}

/** Pläne des Manifests, die im Branch fehlen (`git cat-file -e <branch>:<path>`). */
export async function plansInBranch(
  clone: string,
  branch: string,
  paths: string[],
): Promise<string[]> {
  const missing: string[] = [];
  for (const path of paths) {
    const r = await git(['cat-file', '-e', `${branch}:${path}`], {
      cwd: clone,
      okExitCodes: [0, 128],
    });
    if (r.exitCode !== 0) missing.push(path);
  }
  return missing;
}

/** Props des Issues, die ein Teil erbt, soweit gesetzt (`backstube.md §2.5.5`, Schritt 3). */
const INHERITED = [
  'backstube.choices',
  'backstube.target',
  'backstube.merge',
  'backstube.harness',
  'backstube.dir',
  'backstube.proposal',
] as const;

function partProps(issue: Issue, m: Manifest, p: SplitPart): Record<string, PropValue> {
  const own = issue.props ?? {};
  const props: Record<string, PropValue> = {};
  for (const key of INHERITED) {
    const v = own[key];
    if (v !== undefined) props[key] = v;
  }
  const workflow = p.workflow ?? own['backstube.workflow'];
  if (workflow !== undefined) props['backstube.workflow'] = workflow;
  const repo = p.repo ?? own['backstube.repo'];
  if (repo !== undefined) props['backstube.repo'] = repo;
  if (m.source === 'plans' && p.plan !== undefined) {
    props['backstube.phase'] = 'build';
    props['backstube.plan'] = p.plan;
  }
  return props;
}

export type SplitOpts = {
  /** Merge-Commit des Doku-Jobs; verlinkt das Issue im selben Batch. */
  sha?: string;
  /**
   * Größter `rank` im Backlog, aus dem Snapshot des Aufrufers. Nur für ein Issue ohne `rank`: Die
   * Teile folgen ihm in Manifest-Reihenfolge, statt sich vor gerankte, fremde Issues zu schieben.
   * Der Gleichstand ohne `rank` (`created`, dann zufällige `id`, backe.md §2.18) ergäbe keine
   * Manifest-Reihenfolge; fehlt `rankAfter`, bekommen die Teile deshalb gar keinen `rank`.
   */
  rankAfter?: number;
};

/** Der Split als ein Batch von `backstube` (`backstube.md §2.5.5`, Schritt 3). */
export function splitOps(issue: Issue, m: Manifest, opts: SplitOpts = {}): Operation[] {
  const { sha } = opts;
  const ref = (key: string) => `$p${m.parts.findIndex((p) => p.key === key) + 1}`;
  // Ein gerantes Issue gibt den Teilen seine Stelle; sonst folgen sie dem größten Rang.
  const base = issue.rank ?? opts.rankAfter;
  const ops: Operation[] = m.parts.map((p, i) => ({
    op: 'issue.create',
    ref: `$p${i + 1}`,
    title: p.title,
    body: p.body ?? `Implements the plan ${p.plan ?? ''}`.trimEnd(),
    parent: issue.id,
    ...(issue.projects === undefined ? {} : { projects: issue.projects }),
    ...(issue.sprints === undefined ? {} : { sprints: issue.sprints }),
    ...(issue.repos === undefined ? {} : { repos: issue.repos }),
    ...(base === undefined ? {} : { rank: base + i + 1 }),
    ...(p.depends_on.length === 0 ? {} : { depends_on: p.depends_on.map(ref) }),
    props: partProps(issue, m, p),
  }));
  const repo = mainRepoRef(issue)?.split('@')[0];
  if (sha !== undefined && repo !== undefined) {
    ops.push({ op: 'issue.link', id: issue.id, repo, ref: sha });
  }
  if (issue.assignee !== undefined) {
    ops.push({
      op: 'issue.edit',
      id: issue.id,
      set: { assignee: { from: issue.assignee, to: null } },
    });
  }
  if (issue.state !== 'todo') {
    ops.push({ op: 'issue.move', id: issue.id, from: issue.state, to: 'todo' });
  }
  const done: Props = { 'backstube.phase': 'close', 'backstube.status': 'done' };
  ops.push(...editProps(issue, done));
  ops.push({ op: 'attach.rm', id: issue.id, name: SPLIT_FILE });
  ops.push({ op: 'comment.add', id: issue.id, body: splitComment(m.parts) });
  return ops;
}
