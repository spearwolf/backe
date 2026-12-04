/**
 * Split-Manifest, die Operationen des Split-Batches und der Handler der Aktion `split`
 * (`backstube.md §2.5.5`, §2.9.3 Punkt 3.1). Prüfung und Batch sind rein; `plansInBranch` und
 * `runSplit` lesen Git und schreiben ins Backlog.
 */
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { BackeError } from '../core/errors.ts';
import { parseRepoRef } from '../core/names.ts';
import type { Issue, PropValue } from '../core/schemas.ts';
import { MAIN_LINE, type State } from '../core/state.ts';
import { git } from '../git/exec.ts';
import type { Operation, OpOf } from '../ops/operation.ts';
import { getAttachment } from '../services/attachments.ts';
import { openSnapshot } from '../services/read.ts';
import { locateRepo } from '../services/repo-local.ts';
import type { Action } from './actions.ts';
import {
  type SplitApprovalPart,
  splitApprovalBody,
  splitApprovalOptions,
  splitApprovalTitle,
  splitComment,
  splitHeldText,
  splitInvalidText,
  splitMissingPlansReason,
  splitRevisedText,
  splitSinglePartText,
} from './backlog-texts.ts';
import {
  checkExpect,
  editProps,
  hold,
  issueIn,
  type Props,
  readIssue,
  type Target,
  writeBackstube,
  writeIssue,
} from './backlog-writes.ts';
import { planGateActive } from './choices.ts';
import { kvDelete, kvGet, kvSet, listRuns, type MergeJobRow } from './db/tables.ts';
import type { EngineDeps } from './execute.ts';
import { backstubeView, mainRepoRef } from './issue-view.ts';
import { Skipped } from './journal.ts';
import { latestRun } from './rules/shared.ts';
import { type CleanedBranch, issueBranch } from './workdirs.ts';
import { matchingRemote, resolveBase } from './worktree.ts';

/** Name des Manifest-Anhangs am Issue. */
export const SPLIT_FILE = 'split.json';

/** Hängt das Manifest `split.json` am Issue? */
export function hasManifest(issue: Issue): boolean {
  return (issue.attachments ?? []).some((x) => x.name === SPLIT_FILE);
}

export type SplitPart = {
  key: string;
  title: string;
  plan?: string;
  body?: string;
  depends_on: string[];
  repo?: string;
  workflow?: string;
};

/**
 * Steckt das Issue in der Doku-Merge-Schleife (`backstube.md §2.5.5`, Schritt 2)? Ja, wenn sein
 * jüngster Merge-Job ein Doku-Job ist, der nicht gemergt hat: Dann gehört `split.json` diesem Job,
 * durch `integrate` und das folgende Review hindurch; Regel 3.1 plant keinen Split, und ein
 * Phasenstart entfernt es nicht. Auf `merged` geht ein Doku-Job erst nach seinem Abschluss-Batch
 * (Split, Abschluss oder Hold); ein gemergter Doku-Job der Vorrunde hält eine neue Runde nicht auf.
 */
export function inDocsLoop(jobs: readonly MergeJobRow[], issue: string): boolean {
  const latest = latestMergeJob(jobs, issue);
  return latest?.kind === 'docs' && latest.status !== 'merged';
}

/** Der jüngste Merge-Job des Issues (höchste `id`), falls es einen gibt. */
export function latestMergeJob(
  jobs: readonly MergeJobRow[],
  issue: string,
): MergeJobRow | undefined {
  let latest: MergeJobRow | undefined;
  for (const j of jobs) if (j.issue_id === issue && (latest?.id ?? -1) < j.id) latest = j;
  return latest;
}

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
  /** Strikter Modus des Backlogs (`workflow.strict`): Moves nur zu Nachbarn. */
  strict?: boolean;
  /**
   * Größter `rank` im Backlog, aus dem Snapshot des Aufrufers. Nur für ein Issue ohne `rank`: Die
   * Teile folgen ihm in Manifest-Reihenfolge, statt sich vor gerankte, fremde Issues zu schieben.
   * Der Gleichstand ohne `rank` (`created`, dann zufällige `id`, backe.md §2.18) ergäbe keine
   * Manifest-Reihenfolge; fehlt `rankAfter`, bekommen die Teile deshalb gar keinen `rank`.
   */
  rankAfter?: number;
};

/**
 * Moves von `from` nach `to`; im strikten Modus (`workflow.strict`) Schritt für Schritt über die
 * Nachbarn der Hauptlinie, etwa `review → in_progress → todo` (`backe.md §2.6`).
 */
function movesTo(id: string, from: State, to: State, strict: boolean): Operation[] {
  const a = MAIN_LINE.indexOf(from);
  const b = MAIN_LINE.indexOf(to);
  if (!strict || a < 0 || b < 0) return [{ op: 'issue.move', id, from, to }];
  const step = a < b ? 1 : -1;
  const ops: Operation[] = [];
  for (let i = a; i !== b; i += step) {
    ops.push({
      op: 'issue.move',
      id,
      from: MAIN_LINE[i] as State,
      to: MAIN_LINE[i + step] as State,
    });
  }
  return ops;
}

/** Steht das Issue auf `on_hold` oder `blocked`? Dann gewinnt dieser Stand gegen jeden Abschluss-Batch. */
export function isPaused(issue: Issue): boolean {
  return issue.state === 'on_hold' || issue.state === 'blocked';
}

/**
 * Das Issue wartet auf seine Teile (`backstube.md §2.5.5`, Schritt 3 und »Warum `todo` ohne
 * Assignee«): Assignee entfernt, `todo`, `backstube.phase: close`, `backstube.status: done`. Sind
 * alle Teile erledigt, schließt Regel 2.6 es ab. Im strikten Modus geht der Move über die Nachbarn,
 * nach einer `integrate`-Runde also von `review` über `in_progress`. Hat der Mensch das Issue
 * angehalten oder blockiert (`isPaused`), gewinnt dieser Stand: Der Batch verlässt ihn über
 * `paused_from` (im strikten Modus darüber hinweg bis `todo`) und versetzt das Issue danach wieder
 * in denselben Stand (mit `end: 'hold'` auf `on_hold`, `blocked_by` entfällt dann), sodass ein `resume` in den Wartezustand führt statt in die Phase vor dem
 * Abschluss. Fehlt im strikten Modus `paused_from`, gibt es keinen erlaubten Weg: Dann bleibt das
 * Issue unberührt, und der Batch schreibt weder Moves noch Properties.
 */
export function awaitPartsOps(
  issue: Issue,
  strict: boolean,
  end: 'same' | 'hold' = 'same',
): Operation[] {
  const held = isPaused(issue);
  if (noWayOut(issue, strict)) return [];
  const ops: Operation[] = [];
  if (issue.assignee !== undefined) {
    ops.push({
      op: 'issue.edit',
      id: issue.id,
      set: { assignee: { from: issue.assignee, to: null } },
    });
  }
  if (held) ops.push(...leaveHoldOps(issue, strict));
  else if (issue.state !== 'todo') ops.push(...movesTo(issue.id, issue.state, 'todo', strict));
  const done: Props = { 'backstube.phase': 'close', 'backstube.status': 'done' };
  ops.push(...editProps(issue, done));
  if (held) {
    ops.push({
      op: 'issue.move',
      id: issue.id,
      from: 'todo',
      to: end === 'hold' ? 'on_hold' : issue.state,
      ...(end === 'same' && issue.state === 'blocked' && issue.blocked_by !== undefined
        ? { blocked_by: issue.blocked_by }
        : {}),
    });
  }
  return ops;
}

/** Gibt es im strikten Modus keinen erlaubten Weg aus dem Hold, weil `paused_from` fehlt? */
export function noWayOut(issue: Issue, strict: boolean): boolean {
  return isPaused(issue) && strict && issue.paused_from === undefined;
}

/**
 * Aus `on_hold` oder `blocked` nach `todo`. Im strikten Modus erlaubt der Move aus dem Hold nur
 * `paused_from` und dessen Nachbarn (`planTransition`); der Weg geht deshalb erst nach
 * `paused_from`, dann Schritt für Schritt weiter (`movesTo`).
 */
function leaveHoldOps(issue: Issue, strict: boolean): Operation[] {
  const anchor = issue.paused_from;
  if (!strict || anchor === undefined || anchor === 'todo') {
    return [{ op: 'issue.move', id: issue.id, from: issue.state, to: 'todo' }];
  }
  return [
    { op: 'issue.move', id: issue.id, from: issue.state, to: anchor },
    ...movesTo(issue.id, anchor, 'todo', true),
  ];
}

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
  ops.push(...awaitPartsOps(issue, opts.strict ?? false));
  ops.push({ op: 'attach.rm', id: issue.id, name: SPLIT_FILE });
  ops.push({ op: 'comment.add', id: issue.id, body: splitComment(m.parts) });
  return ops;
}

// --- Freigabe ------------------------------------------------------------------------------------

/** `kv`-Schlüssel der Freigabe »Plansatz freigeben?« eines Issues: hält die Entscheidungs-ID. */
export const splitGateKey = (issue: string): string => `split_gate:${issue}`;

export type SplitApproval = 'none' | 'pending' | 'approve' | 'revise' | 'cancel';

const SETTLED = new Set(['done', 'cancelled', 'rejected']);

/**
 * Stand der Freigabe: `done` mit `decision.chosen` `approve` oder `revise` zählt so; jedes andere
 * Ende (`cancelled`, `rejected`, `done` ohne oder mit anderer Wahl) zählt als `cancel`
 * (`backstube.md §2.5.5`, Schritt 1).
 */
export function splitApprovalOf(decision: Issue | undefined): SplitApproval {
  if (!decision) return 'none';
  if (!SETTLED.has(decision.state)) return 'pending';
  const chosen = decision.props?.['decision.chosen'];
  if (decision.state === 'done' && (chosen === 'approve' || chosen === 'revise')) return chosen;
  return 'cancel';
}

/** Ist `decision` die Freigabe des Splits von `issueId`? */
export function isSplitApproval(decision: Issue, issueId: string): boolean {
  return (
    decision.props?.kind === 'decision' &&
    decision.props['backstube.asked_by'] === issueId &&
    decision.title === splitApprovalTitle(issueId)
  );
}

type WriteDb = Pick<EngineDeps, 'as' | 'cfg' | 'db'>;

/** Die offene Freigabe des Issues, falls eine steht; bei mehreren die kleinste ID. */
async function openSplitApproval(deps: WriteDb, issue: string): Promise<string | undefined> {
  const { snapshot } = await openSnapshot(await deps.as('backstube'));
  const open: string[] = [];
  for (const [id, stored] of snapshot.issues) {
    if (isSplitApproval(stored.data, issue) && splitApprovalOf(stored.data) === 'pending') {
      open.push(id);
    }
  }
  return open.sort()[0];
}

/** Ein Satz Inhalt je Teil: der erste Satz des Bodys bzw. das Ziel des Plans (`summaries`). */
function firstSentence(text: string): string {
  const line = text.split('\n').find((l) => l.trim() !== '') ?? '';
  const clean = line
    .replace(/^#+\s*/, '')
    .replace(/\*\*/g, '')
    .trim();
  return clean.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? clean;
}

/**
 * Stellt die Frage »Plansatz freigeben?« (`backstube.md §2.5.5`, Schritt 1) in einem Batch als
 * `backstube`: die Entscheidung an den Menschen mit `backstube.asked_by` und `blocked` mit
 * `blocked_by` darauf, danach `split_gate:<issue>`. Steht schon eine offene Frage des Issues (ein
 * Abbruch zwischen Batch und Zuordnung), gilt sie, und nichts wird geschrieben. `summaries` sind
 * die Sätze Inhalt je Teil, in Manifest-Reihenfolge.
 */
export async function askSplitApproval(
  deps: WriteDb,
  target: Target,
  m: Manifest,
  summaries: readonly string[] = m.parts.map((p) => firstSentence(p.body ?? '')),
): Promise<string> {
  const { issue } = target;
  let id = await openSplitApproval(deps, issue);
  if (id !== undefined) checkExpect(await readIssue(deps, issue), target.expect);
  else {
    const parts: SplitApprovalPart[] = m.parts.map((p, i) => ({
      key: p.key,
      title: p.title,
      depends_on: p.depends_on,
      summary: summaries[i] ?? '',
    }));
    const refs = await writeIssue(deps, target, (current) => {
      const decision: OpOf<'issue.create'> = {
        op: 'issue.create',
        ref: '$d1',
        title: splitApprovalTitle(issue),
        body: splitApprovalBody({ issue, source: m.source, parts }),
        assignee: deps.cfg.human,
        props: {
          kind: 'decision',
          'backstube.asked_by': issue,
          'decision.options': splitApprovalOptions(issue),
          'decision.recommended': 'approve',
        },
      };
      if ((current.projects ?? []).length > 0) decision.projects = current.projects;
      if ((current.sprints ?? []).length > 0) decision.sprints = current.sprints;
      return [
        decision,
        { op: 'issue.move', id: issue, from: current.state, to: 'blocked', blocked_by: ['$d1'] },
      ];
    });
    id = refs.$d1 as string;
  }
  // Erst die Frage, dann die Zuordnung: Umgekehrt zeigte sie auf eine Frage, die es nie gab.
  kvSet(deps.db, splitGateKey(issue), id);
  return id;
}

// --- Handler -------------------------------------------------------------------------------------

type Repo = Awaited<ReturnType<typeof locateRepo>>;
type SplitAction = Extract<Action, { kind: 'split' }>;
export type SplitDeps = Pick<EngineDeps, 'as' | 'cfg' | 'db' | 'workdirs' | 'workflows'>;

export type SplitResult =
  | { invalid: string }
  | { single: string }
  | { decision: string }
  | { revised: string }
  | { held: string }
  | { phase: 'merge'; commits: number }
  | { parts: string[]; branches: CleanedBranch[] };

/** Das Haupt-Repo des Issues, sofern sein Workflow eines hat; ohne lokalen Pfad wirft es. */
async function repoOf(deps: SplitDeps, a: SplitAction, issue: Issue): Promise<Repo | undefined> {
  if (deps.workflows.get(a.workflow)?.repo === 'none') return undefined;
  const ref = mainRepoRef(issue);
  if (ref === undefined) return undefined;
  return locateRepo(await deps.as('backstube'), parseRepoRef(ref).name);
}

/**
 * Die teilende Phase: die des jüngsten Runs, der eine Phase des Workflows war (eine Rückfrage-
 * Session zählt nicht), sonst `backstube.phase`.
 */
function splittingPhase(deps: SplitDeps, a: SplitAction, issue: Issue): string | undefined {
  const phases = new Set(deps.workflows.get(a.workflow)?.phases.map((p) => p.name));
  const runs = listRuns(deps.db, { issues: [a.issue] }).filter((r) => phases.has(r.phase));
  return latestRun(runs, a.issue)?.phase ?? backstubeView(issue).phase;
}

/**
 * Das Manifest aus dem Anhang `split.json` am Issue, geprüft mit `parseManifest`. Der Split und der
 * Abschluss-Batch eines Doku-Jobs lesen es so.
 */
export async function attachedManifest(
  deps: Pick<EngineDeps, 'as' | 'cfg'>,
  id: string,
): Promise<Manifest | { invalid: string }> {
  const att = await getAttachment(await deps.as('backstube'), id, SPLIT_FILE);
  if (!('path' in att)) return { invalid: `${SPLIT_FILE} is a link, not a JSON file` };
  let json: unknown;
  try {
    json = JSON.parse(await readFile(att.path, 'utf8'));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return { invalid: `${SPLIT_FILE} is not valid JSON (${error.message})` };
  }
  return parseManifest(json, deps.cfg.limits);
}

/** Das Manifest aus dem Anhang, geprüft samt der Pläne im Issue-Branch. */
async function readManifest(
  deps: SplitDeps,
  id: string,
  repo: Repo | undefined,
): Promise<Manifest | { invalid: string }> {
  const m = await attachedManifest(deps, id);
  if ('invalid' in m || m.source !== 'plans') return m;
  const paths = m.parts.map((p) => p.plan as string);
  const branch = issueBranch(id);
  const missing = repo === undefined ? paths : await plansInBranch(repo.path, branch, paths);
  return missing.length === 0 ? m : { invalid: splitMissingPlansReason(branch, missing) };
}

/** Ziel des Plans aus dem Issue-Branch: die Zeile `**Goal:**`, sonst die Überschrift. */
async function planSummaries(m: Manifest, repo: Repo | undefined, id: string): Promise<string[]> {
  return Promise.all(
    m.parts.map(async (p) => {
      if (p.plan === undefined || repo === undefined) return firstSentence(p.body ?? '');
      const r = await git(['show', `${issueBranch(id)}:${p.plan}`], {
        cwd: repo.path,
        okExitCodes: [0, 128],
      });
      const goal = r.stdout.split('\n').find((l) => /^\*\*Goal:\*\*/.test(l.trim()));
      const text = (goal ?? r.stdout).replace(/^\s*\*\*Goal:\*\*\s*/, '');
      return firstSentence(text) || `Implements the plan ${p.plan}.`;
    }),
  );
}

/**
 * Commits des Issue-Branches über dem Ziel-Branch (`backstube.md §2.5.5`, Schritt 2). Die Basis
 * wie beim frischen Stand (`resolveBase`); scheitert der Fetch, zählt der zuletzt geholte Stand.
 * Ohne Branch oder `default_ref` gibt es keine Commits.
 */
async function commitsOverTarget(repo: Repo | undefined, id: string): Promise<number> {
  if (repo?.defaultRef === undefined) return 0;
  const branch = `refs/heads/${issueBranch(id)}`;
  const exists = await git(['rev-parse', '-q', '--verify', branch], {
    cwd: repo.path,
    okExitCodes: [0, 1],
  });
  if (exists.exitCode !== 0) return 0;
  let base: string;
  try {
    base = (
      await resolveBase(repo.path, { canonical: repo.canonical, defaultRef: repo.defaultRef })
    ).ref;
  } catch (error) {
    if (!(error instanceof BackeError)) throw error;
    const remote = await matchingRemote(repo.path, repo.canonical);
    base =
      remote === undefined
        ? `refs/heads/${repo.defaultRef}`
        : `refs/remotes/${remote}/${repo.defaultRef}`;
  }
  const r = await git(['rev-list', '--count', `${base}..${branch}`], { cwd: repo.path });
  return Number(r.stdout.trim());
}

/** Größter `rank` im Backlog, `0` ohne gerantes Issue (`splitOps`, `rankAfter`). */
export function maxRank(issues: Iterable<{ data: Issue }>): number {
  let max = 0;
  for (const { data } of issues) if (data.rank !== undefined && data.rank > max) max = data.rank;
  return max;
}

/**
 * Regel 3.1, der Split (`backstube.md §2.5.5`), in dieser Reihenfolge: Steht die Frage in
 * `split_gate:<issue>` noch offen, nichts (`skipped`). Sonst Manifest lesen und prüfen
 * (samt Plänen im Branch); ungültig → ein Batch mit Kommentar, `attach.rm`, teilender Phase,
 * `failed` und `attempts + 1`. Ein Teil → kein Split, `attach.rm` und Kommentar, bei `plans`
 * `backstube.plan`; der nächste Tick startet die nächste Phase. Freigabe nötig (`gates.split` oder
 * das Plan-Gate der teilenden Phase) → ohne Antwort in `split_gate:<issue>` die Frage;
 * `revise` → teilende Phase ohne Status, `attach.rm`; `cancel` → `on_hold`. Beide
 * löschen `split_gate` vor ihrem Write: Scheitert er, fragt der nächste Tick erneut, statt eine
 * alte Antwort auf ein neues Manifest anzuwenden. Freigegeben bzw. ohne Gate: Commits im Branch →
 * `backstube.phase: merge` (Doku-Job, Status bleibt `done`); ohne Commits der Split-Batch direkt,
 * danach Worktree und Branch weg. `split_gate` fällt bei `approve` nach dem Write weg, damit ein
 * gescheiterter Write nicht ein zweites Mal fragt.
 */
export async function runSplit(a: SplitAction, deps: SplitDeps): Promise<SplitResult | Skipped> {
  const issue = await readIssue(deps, a.issue);
  checkExpect(issue, a.expect);
  if (!hasManifest(issue)) return new Skipped('no_manifest');
  // Eine offene Frage zuerst: Ein fortgesetztes, unbeantwortetes Issue liest und prüft sonst
  // jeden Tick das Manifest samt Plänen im Branch.
  const key = splitGateKey(a.issue);
  const id = kvGet(deps.db, key);
  const answer = splitApprovalOf(id === undefined ? undefined : await findIssue(deps, id));
  if (answer === 'pending') return new Skipped('split_gate_pending');
  const repo = await repoOf(deps, a, issue);
  const phase = splittingPhase(deps, a, issue);
  const rm: OpOf<'attach.rm'> = { op: 'attach.rm', id: a.issue, name: SPLIT_FILE };
  const m = await readManifest(deps, a.issue, repo);

  if ('invalid' in m) {
    await writeIssue(deps, a, (current) => [
      ...editProps(current, {
        ...(phase === undefined ? {} : { 'backstube.phase': phase }),
        'backstube.status': 'failed',
        'backstube.attempts': backstubeView(current).attempts + 1,
      }),
      rm,
      { op: 'comment.add', id: a.issue, body: splitInvalidText(m.invalid, phase ?? '') },
    ]);
    return { invalid: m.invalid };
  }

  const [only] = m.parts;
  if (m.parts.length === 1 && only !== undefined) {
    const plan = m.source === 'plans' ? only.plan : undefined;
    await writeIssue(deps, a, (current) => [
      ...editProps(current, plan === undefined ? {} : { 'backstube.plan': plan }),
      rm,
      { op: 'comment.add', id: a.issue, body: splitSinglePartText(plan) },
    ]);
    return { single: only.key };
  }

  const def = deps.workflows.get(a.workflow)?.phases.find((p) => p.name === phase);
  const gated =
    deps.cfg.gates.split ||
    (def !== undefined && planGateActive(def, backstubeView(issue), deps.cfg));
  if (gated) {
    if (answer === 'none') {
      const summaries = await planSummaries(m, repo, a.issue);
      return { decision: await askSplitApproval(deps, a, m, summaries) };
    }
    if (answer === 'revise') {
      kvDelete(deps.db, key);
      await writeIssue(deps, a, (current) => [
        ...editProps(current, {
          ...(phase === undefined ? {} : { 'backstube.phase': phase }),
          'backstube.status': null,
        }),
        rm,
        { op: 'comment.add', id: a.issue, body: splitRevisedText(id as string, phase ?? '') },
      ]);
      return { revised: id as string };
    }
    if (answer === 'cancel') {
      kvDelete(deps.db, key);
      return hold(deps, a, splitHeldText(a.issue, id as string));
    }
  }

  const commits = await commitsOverTarget(repo, a.issue);
  if (commits > 0) {
    await writeIssue(deps, a, (current) => editProps(current, { 'backstube.phase': 'merge' }));
    kvDelete(deps.db, key);
    return { phase: 'merge', commits };
  }
  const refs = await writeBackstube(deps, (snapshot) => {
    const current = issueIn(snapshot, a.issue);
    checkExpect(current, a.expect);
    return splitOps(current, m, {
      rankAfter: maxRank(snapshot.issues.values()),
      strict: snapshot.config.workflow.strict,
    });
  });
  kvDelete(deps.db, key);
  // Die gelöschten Branches samt Commit stehen im Journal, wiederherstellbar wie beim Merge.
  const branches = await deps.workdirs.cleanup(a.issue);
  return { parts: m.parts.map((_, i) => refs[`$p${i + 1}`] as string), branches };
}

/** Ein Issue aus der Arbeitskopie von `backstube`, `undefined`, wenn es fehlt. */
async function findIssue(deps: SplitDeps, id: string): Promise<Issue | undefined> {
  const { snapshot } = await openSnapshot(await deps.as('backstube'));
  return snapshot.issues.get(id)?.data;
}
