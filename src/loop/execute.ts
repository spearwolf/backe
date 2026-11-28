/**
 * Der Executor (`backstube.md §2.9.3` Punkt 4): führt eine geplante Aktion zwischen zwei
 * Journal-Einträgen aus (§2.9.2). Ins Backlog schreibt er nur über den Service-Layer, als
 * `backstube`; einzig der Claim läuft als Slot. Wer welche Property schreibt, regelt §2.4.
 *
 * Reihenfolge bei Abstürzen: Eine Run-Zeile schließt vor dem Backlog-Write, der den Fehlversuch
 * bucht. Bricht es dazwischen ab, bucht der nächste Tick ihn nicht doppelt (Regel 2.3 sieht keinen
 * laufenden Run mehr, Regel 2.2 keinen offenen).
 */
import { isDeepStrictEqual } from 'node:util';
import type { ResolvedContext } from '../context/resolve.ts';
import { BackeError } from '../core/errors.ts';
import { parseRepoRef } from '../core/names.ts';
import type { Issue, PropValue } from '../core/schemas.ts';
import type { Operation, OpOf } from '../ops/operation.ts';
import { type ClaimDeps, claimIssue, nextClaim } from '../services/claim.ts';
import { listIssues } from '../services/issue-list.ts';
import { resumeIssue } from '../services/issues.ts';
import type { NextQuery } from '../services/next.ts';
import { openSnapshot } from '../services/read.ts';
import { syncNow } from '../services/sync.ts';
import { executeWrite } from '../services/write.ts';
import type { BacklogSnapshot } from '../store/snapshot.ts';
import type { Action } from './actions.ts';
import {
  escalationBody,
  escalationComment,
  escalationTitle,
  holdText,
  mergeWithoutRepoText,
} from './backlog-texts.ts';
import type { WorkflowDef } from './config.ts';
import {
  insertMergeJob,
  insertRun,
  listOrders,
  listRuns,
  type OrderRow,
  type RunStatus,
  updateMergeJob,
  updateRun,
} from './db/tables.ts';
import { m } from './execute.messages.ts';
import { type JournalEntry, journaled, Skipped } from './journal.ts';
import type { LoopPaths } from './paths.ts';
import { spawnEnv, startPrompt } from './prompt.ts';
import { latestRun } from './rules/shared.ts';
import type { HarnessRuntime } from './runtime/types.ts';
import type { SnapshotDeps } from './snapshot.ts';
import type { Workdirs } from './workdirs.ts';
import { backstubeView, resolveStart, type StartPlan } from './workflows.ts';

export type EngineDeps = SnapshotDeps & {
  paths: LoopPaths;
  workdirs: Workdirs;
  workflows: Map<string, WorkflowDef>;
  now(): Date;
  tick: number;
  /**
   * Testhaken für simulierte Abstürze: läuft, sobald eine Aktion ihren Zustand festgeschrieben hat
   * und bevor die Folge beginnt. `claim` ruft ihn nach dem Push des Claims, `start_phase` und
   * `restart` nach Run-Zeile und Backlog-Write, vor `spawn`.
   */
  hooks?: { afterStarted?: (a: Action) => void };
  /** Abhängigkeiten der Sync-Runden von Claim und Slot-Sync. */
  sync?: ClaimDeps;
};

type Props = Record<string, PropValue | null>;
type Derive = (s: BacklogSnapshot) => Operation[];

/**
 * Führt eine Aktion aus, mit `started` davor und `succeeded`, `skipped` oder `failed` danach. Ein
 * `BackeError` steht dann im Journal und hält die Schleife nicht an; alles andere wird geworfen.
 */
export async function executeAction(a: Action, deps: EngineDeps): Promise<void> {
  try {
    await perform(a, deps);
  } catch (error) {
    if (!(error instanceof BackeError)) throw error;
  }
}

function entryOf(a: Action, tick: number): JournalEntry {
  const entry: JournalEntry = { tick, action: a.kind, rule: a.rule, payload: a };
  if ('issue' in a) entry.issue_id = a.issue;
  // `step_events.run_id` verweist auf `runs`: `start_phase` legt seinen Run erst an und nennt ihn
  // im Ergebnis; die übrigen Aktionen tragen einen Run, den es schon gibt.
  if ('run' in a && a.run !== undefined) entry.run_id = a.run;
  return entry;
}

async function perform(a: Action, deps: EngineDeps): Promise<void> {
  const entry = entryOf(a, deps.tick);
  const opts = { now: deps.now };
  if (a.kind !== 'claim') {
    await journaled(deps.db, entry, () => effect(a, deps), opts);
    return;
  }
  // Der Start nach dem Claim ist eine eigene Aktion mit eigenem Eintrag, im selben Tick.
  const claimed = await journaled(deps.db, entry, () => claim(a, deps), opts);
  if (!(claimed instanceof Skipped) && claimed.next !== undefined)
    await perform(claimed.next, deps);
}

async function effect(a: Exclude<Action, { kind: 'claim' }>, deps: EngineDeps): Promise<unknown> {
  switch (a.kind) {
    case 'start_phase':
      return startPhase(a, a, deps);
    case 'restart':
      return startPhase(
        {
          issue: a.issue,
          slot: a.slot,
          plan: a.plan,
          resetAttempts: false,
          bumpRound: false,
          replaces: a.run,
        },
        a,
        deps,
      );
    case 'kill':
      await runtimeFor(deps, harnessOf(deps, a.issue, a.run)).kill(a.handle);
      return closeAndBook(deps, a.issue, a.run, a.runStatus, a.attempts);
    case 'close_run':
      return closeAndBook(deps, a.issue, a.run, a.runStatus, a.attempts);
    case 'book_crash':
      if (a.run !== undefined) closeRun(deps, a.run, 'failed');
      return writeProps(deps, a.issue, {
        'backstube.attempts': a.attempts,
        'backstube.status': 'failed',
      });
    case 'stall':
      await runtimeFor(deps, harnessOf(deps, a.issue, a.run)).kill(a.handle);
      closeRun(deps, a.run, 'stalled');
      return writeProps(deps, a.issue, {
        'backstube.attempts': a.attempts,
        'backstube.status': 'stalled',
      });
    case 'sync_slot':
      await syncNow(await deps.as(a.slot), deps.sync);
      return undefined;
    case 'escalate':
      return escalate(a, deps);
    case 'resume':
      return resume(a, deps);
    case 'requeue_job':
      updateMergeJob(deps.db, a.job, { status: 'pending', step: null }, deps.now());
      return undefined;
    case 'enqueue_merge':
      return enqueueMerge(a.issue, deps);
    case 'hold':
      return hold(deps, a.issue, a.reason);
    default: {
      const unreachable: never = a;
      return unreachable;
    }
  }
}

// --- Backlog ----------------------------------------------------------------------------------

function issueIn(s: BacklogSnapshot, id: string): Issue {
  const stored = s.issues.get(id);
  if (stored === undefined) throw new BackeError('not_found', m.issueNotFound(id));
  return stored.data;
}

async function readIssue(deps: EngineDeps, id: string): Promise<Issue> {
  const { snapshot } = await openSnapshot(await deps.as('backstube'));
  return issueIn(snapshot, id);
}

/** `issue.edit` mit Vorbedingungen aus dem frischen Stand; ohne wirksame Änderung keine Operation. */
function editProps(issue: Issue, props: Props): OpOf<'issue.edit'>[] {
  const changes: NonNullable<OpOf<'issue.edit'>['props']> = {};
  for (const [key, to] of Object.entries(props)) {
    const own = issue.props !== undefined && Object.hasOwn(issue.props, key);
    const from = (own ? issue.props?.[key] : null) ?? null;
    if (!isDeepStrictEqual(from, to)) changes[key] = { from, to };
  }
  return Object.keys(changes).length === 0
    ? []
    : [{ op: 'issue.edit', id: issue.id, props: changes }];
}

/** Ein Batch als `backstube`, abgeleitet unter dem Write-Lock; liefert die aufgelösten Platzhalter. */
async function writeBackstube(deps: EngineDeps, derive: Derive): Promise<Record<string, string>> {
  const r = await executeWrite(await deps.as('backstube'), { kind: 'derive', derive });
  return r.refs;
}

async function writeProps(deps: EngineDeps, id: string, props: Props): Promise<undefined> {
  await writeBackstube(deps, (s) => editProps(issueIn(s, id), props));
  return undefined;
}

async function hold(deps: EngineDeps, id: string, reason: string): Promise<{ held: string }> {
  await writeBackstube(deps, (s) => {
    const issue = issueIn(s, id);
    return [
      { op: 'issue.move', id, from: issue.state, to: 'on_hold' },
      { op: 'comment.add', id, body: reason },
    ];
  });
  return { held: reason };
}

/** Eskalation nach `backstube.md §2.7.4`: Kommentar, Entscheidung an den Menschen, `blocked`. */
async function escalate(
  a: Extract<Action, { kind: 'escalate' }>,
  deps: EngineDeps,
): Promise<{ decision: string | undefined }> {
  const { limits, human } = deps.cfg;
  const limit = a.reason === 'attempts' ? limits.attempts : limits.review_rounds;
  const refs = await writeBackstube(deps, (s) => {
    const issue = issueIn(s, a.issue);
    const decision: OpOf<'issue.create'> = {
      op: 'issue.create',
      ref: '$e1',
      title: escalationTitle(a.issue),
      body: escalationBody(a.issue),
      assignee: human,
      props: { kind: 'decision' },
    };
    if ((issue.projects ?? []).length > 0) decision.projects = issue.projects;
    if ((issue.sprints ?? []).length > 0) decision.sprints = issue.sprints;
    return [
      {
        op: 'comment.add',
        id: a.issue,
        body: escalationComment({ issue: a.issue, reason: a.reason, count: a.count, limit }),
      },
      decision,
      { op: 'issue.move', id: a.issue, from: issue.state, to: 'blocked', blocked_by: ['$e1'] },
    ];
  });
  return { decision: refs.$e1 };
}

/** Fortsetzen (Regel 2.5); nach einer beantworteten Eskalation mit den Zählern im selben Batch. */
async function resume(
  a: Extract<Action, { kind: 'resume' }>,
  deps: EngineDeps,
): Promise<undefined> {
  if (!a.resetAttempts && !a.resetRound) {
    await resumeIssue(await deps.as('backstube'), a.issue);
    return undefined;
  }
  await writeBackstube(deps, (s) => {
    const issue = issueIn(s, a.issue);
    const resumeOp = { op: 'issue.resume', id: a.issue, from: issue.state } as OpOf<'issue.resume'>;
    return [
      resumeOp,
      ...editProps(issue, {
        ...(a.resetAttempts ? { 'backstube.attempts': 0 } : {}),
        ...(a.resetRound ? { 'backstube.round': 0 } : {}),
      }),
    ];
  });
  return undefined;
}

async function enqueueMerge(
  id: string,
  deps: EngineDeps,
): Promise<{ job: number } | { held: string }> {
  const issue = await readIssue(deps, id);
  const ref = backstubeView(issue).repo ?? issue.repos?.[0];
  if (ref === undefined) return hold(deps, id, mergeWithoutRepoText());
  const job = insertMergeJob(
    deps.db,
    {
      issue_id: id,
      kind: 'issue',
      repo: parseRepoRef(ref).name,
      target: 'default',
      branch: `backstube/${id}`,
    },
    deps.now(),
  );
  return { job: job.id };
}

// --- Runs -------------------------------------------------------------------------------------

function harnessOf(deps: EngineDeps, issue: string, run: string): string | null {
  return listRuns(deps.db, { issues: [issue] }).find((r) => r.id === run)?.harness ?? null;
}

function runtimeFor(deps: EngineDeps, harness: string | null): HarnessRuntime {
  const kind = harness === null ? undefined : deps.cfg.harnesses[harness]?.runtime;
  const runtime = kind === undefined ? undefined : deps.runtimes[kind];
  if (runtime === undefined) throw new BackeError('validation', m.noRuntime(harness ?? ''));
  return runtime;
}

function closeRun(deps: EngineDeps, run: string, status: RunStatus): void {
  updateRun(deps.db, run, { status, ended_at: deps.now().toISOString() });
}

async function closeAndBook(
  deps: EngineDeps,
  issue: string,
  run: string,
  status: RunStatus,
  attempts: number | undefined,
): Promise<undefined> {
  closeRun(deps, run, status);
  if (attempts !== undefined) await writeProps(deps, issue, { 'backstube.attempts': attempts });
  return undefined;
}

type Start = {
  issue: string;
  slot: string;
  plan: StartPlan;
  resetAttempts: boolean;
  bumpRound: boolean;
  /** Bei `restart` der Run der früheren Instanz; er wird `killed`, sobald der neue Run steht. */
  replaces?: string;
};

/**
 * Startet eine Phase: Arbeitsverzeichnis (ein `Hold` hält das Issue an), Run-Zeile ohne Handle,
 * Props als `backstube`, `spawn`, Handle. `s.slot` ist die Identität der Session. Den Harness hält
 * `runs.harness` fest, nicht `backstube.harness`: Die setzt nur der Mensch, und `resolveStart`
 * liest sie zuerst, sie hielte sonst jede spätere Phase fest (`backstube.md §2.4`). Scheitert der
 * Backlog-Write, schließt der Run als `failed`; scheitert `spawn`, auch, und der Fehlversuch wird
 * gebucht. Ein ersetzter Run schließt erst nach dem neuen `insertRun`: Bräche es dazwischen ab,
 * sähe Regel 2.3 `running` ohne laufenden Run und buchte einen Fehlversuch, den es nicht gab.
 */
async function startPhase(
  s: Start,
  a: Action,
  deps: EngineDeps,
): Promise<{ run: string; handle: string } | { held: string }> {
  const issue = await readIssue(deps, s.issue);
  const workflow = deps.workflows.get(s.plan.workflow) as WorkflowDef;
  const prepared = await deps.workdirs.prepare({ issue, workflow });
  if ('hold' in prepared) {
    const held = await hold(deps, s.issue, holdText(prepared.hold));
    if (s.replaces !== undefined) closeRun(deps, s.replaces, 'killed');
    return held;
  }
  const runtime = runtimeFor(deps, s.plan.harness);
  const stamp = deps.now().toISOString();
  const phase = s.plan.phase.name;
  const run = insertRun(deps.db, {
    issue_id: s.issue,
    phase,
    slot: s.slot,
    harness: s.plan.harness,
    cwd: prepared.cwd,
    handle: null,
    status: 'running',
    started_at: stamp,
    heartbeat_at: stamp,
  });
  if (s.replaces !== undefined) closeRun(deps, s.replaces, 'killed');
  try {
    await writeBackstube(deps, (snap) => {
      const current = issueIn(snap, s.issue);
      return editProps(current, {
        'backstube.status': 'running',
        'backstube.session': run.id,
        ...(s.resetAttempts ? { 'backstube.attempts': 0 } : {}),
        ...(s.bumpRound ? { 'backstube.round': backstubeView(current).round + 1 } : {}),
      });
    });
  } catch (error) {
    closeRun(deps, run.id, 'failed');
    throw error;
  }
  deps.hooks?.afterStarted?.(a);
  let handle: string;
  try {
    handle = await runtime.spawn({
      run: run.id,
      issue: s.issue,
      phase,
      slot: s.slot,
      harness: s.plan.harness,
      prompt: startPrompt({
        issue: s.issue,
        workflow: s.plan.workflow,
        phase,
        skills: s.plan.phase.skills,
      }),
      cwd: prepared.cwd,
      addDirs: prepared.addDirs,
      env: spawnEnv({ slot: s.slot, issue: s.issue, phase }),
      mcpServers: [],
    });
  } catch (error) {
    closeRun(deps, run.id, 'failed');
    await writeBackstube(deps, (snap) => {
      const current = issueIn(snap, s.issue);
      return editProps(current, {
        'backstube.attempts': backstubeView(current).attempts + 1,
        'backstube.status': 'failed',
      });
    });
    const reason = error instanceof Error ? error.message : String(error);
    throw new BackeError('unexpected', m.spawnFailed(run.id, reason));
  }
  updateRun(deps.db, run.id, { handle });
  return { run: run.id, handle };
}

// --- Claim ------------------------------------------------------------------------------------

type Claimed = { order: number; issue: string; next?: Action };

/**
 * Regel 3.2: je aktivem Auftrag in Reihenfolge ein Claim als Slot; ohne Kandidat der nächste
 * Auftrag, ohne Kandidat in allen ein `skipped`. Den Start der Phase plant der Claim gleich mit
 * (`next`); eine Phase, die nicht der Slot ausführt, startet Regel 3.1 im nächsten Tick.
 */
async function claim(
  a: Extract<Action, { kind: 'claim' }>,
  deps: EngineDeps,
): Promise<Claimed | Skipped> {
  const ctx = await deps.as(a.slot);
  const active = new Map(listOrders(deps.db, { state: ['active'] }).map((o) => [o.id, o]));
  for (const id of a.orders) {
    const order = active.get(id);
    if (order === undefined) continue;
    const issue = await claimIn(ctx, order, a, deps);
    if (issue === undefined) continue;
    deps.hooks?.afterStarted?.(a);
    const next = startAfterClaim(issue, order, a.slot, deps);
    return { order: id, issue: issue.id, ...(next === undefined ? {} : { next }) };
  }
  return new Skipped('no_candidate');
}

/** Das geclaimte Issue eines Auftrags oder `undefined`, wenn der Auftrag keinen Kandidaten hat. */
async function claimIn(
  ctx: ResolvedContext,
  order: OrderRow,
  a: Extract<Action, { kind: 'claim' }>,
  deps: EngineDeps,
): Promise<Issue | undefined> {
  try {
    if (order.kind === 'issue') {
      const [candidate] = await subtreeCandidates(ctx, order.ref, a, deps);
      if (candidate === undefined) return undefined;
      await claimIssue(ctx, candidate, deps.sync);
      const { snapshot } = await openSnapshot(ctx);
      return snapshot.issues.get(candidate)?.data;
    }
    const q: NextQuery = {
      [order.kind]: order.ref,
      exclude: a.exclude,
      all: true,
      ...(order.level === 'top' ? { level: 'top' as const } : {}),
    };
    return (await nextClaim(ctx, q, deps.sync)).issue;
  } catch (error) {
    if (error instanceof BackeError && error.code === 'not_found') return undefined;
    throw error;
  }
}

/**
 * Kandidaten eines Issue-Auftrags in der Arbeitskopie des Slots, frisch gesynct: die bereiten
 * Issues des Teilbaums (`parent` in-memory), das Issue selbst zuerst, sonst in Rang-Reihenfolge;
 * ohne `exclude` und ohne Issues, die schon jemand anderem gehören.
 */
async function subtreeCandidates(
  ctx: ResolvedContext,
  root: string,
  a: Extract<Action, { kind: 'claim' }>,
  deps: EngineDeps,
): Promise<string[]> {
  await syncNow(ctx, deps.sync);
  const { snapshot } = await openSnapshot(ctx);
  const children = new Map<string, string[]>();
  for (const [id, stored] of snapshot.issues) {
    const parent = stored.data.parent;
    if (parent !== undefined) children.set(parent, [...(children.get(parent) ?? []), id]);
  }
  const subtree = new Set([root]);
  for (const id of subtree) for (const child of children.get(id) ?? []) subtree.add(child);
  const ready = (await listIssues(ctx, { mode: 'ready', all: true, sort: 'rank' })).items
    .map((i) => i.issue)
    .filter(
      (i) =>
        subtree.has(i.id) &&
        !a.exclude.includes(i.id) &&
        (i.assignee === undefined || i.assignee === a.slot),
    )
    .map((i) => i.id);
  return ready.includes(root) ? [root, ...ready.filter((id) => id !== root)] : ready;
}

/** Was nach dem Claim im selben Tick folgt: der Start als Slot, ein Hold oder nichts. */
function startAfterClaim(
  issue: Issue,
  order: OrderRow,
  slot: string,
  deps: EngineDeps,
): Action | undefined {
  const plan = resolveStart(issue, order, deps.cfg, deps.workflows);
  if ('hold' in plan)
    return { rule: '3.2', kind: 'hold', issue: issue.id, reason: holdText(plan.hold) };
  if (plan.phase.role !== 'slot') return undefined;
  const view = backstubeView(issue);
  const failed = view.status === 'failed' || view.status === 'stalled';
  const last = latestRun(listRuns(deps.db, { issues: [issue.id] }), issue.id);
  return {
    rule: '3.2',
    kind: 'start_phase',
    issue: issue.id,
    slot,
    plan,
    resetAttempts: last === undefined ? !failed : last.phase !== plan.phase.name,
    bumpRound: false,
  };
}
