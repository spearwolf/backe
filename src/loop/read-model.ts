/**
 * Lesemodell der Backstube (`backstube.md §2.14`): der einzige Ort, der weiß, was das Schema von
 * `state.db` bedeutet. `backe loop status --format json` und der Tab Loop lesen nur dies.
 * Alles hier liest: `state.db` über eine lesende Verbindung, das Backlog über die Arbeitskopie
 * des übergebenen Kontexts oder aus einem übergebenen Snapshot; nichts wird angelegt oder
 * geschrieben.
 */
import { existsSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type { LockOptions } from '../context/lock.ts';
import type { Homes } from '../context/paths.ts';
import type { ResolvedContext } from '../context/resolve.ts';
import { triagedQuestions } from '../core/decision.ts';
import { BackeError } from '../core/errors.ts';
import type { Issue } from '../core/schemas.ts';
import { openSnapshot } from '../services/read.ts';
import type { BacklogSnapshot } from '../store/snapshot.ts';
import { allowlistHold, listedDenials } from './allowlist-hold.ts';
import { attentionOf, vetoedAttention } from './attention.ts';
import { type LoopConfig, readLoopConfig } from './config.ts';
import { hasKvTable, hasShiftTables, openStateDbReadOnly } from './db/open.ts';
import {
  countShiftIssues,
  type FailureRow,
  getShift,
  kvGet,
  kvKeys,
  listFailures,
  listMergeJobs,
  listOrders,
  listRuns,
  listShiftIssues,
  listShifts,
  type MergeJobRow,
  type OrderRow,
  type RunRow,
  type ShiftRow,
  type StepEventRow,
  selectStepEventsSince,
} from './db/tables.ts';
import { readHarnessPause } from './harness-brake.ts';
import { instanceStatus, NO_INSTANCE } from './instance.ts';
import { readJournal } from './journal.ts';
import { integrateReturnKey } from './merge/integrate.ts';
import { loopPaths } from './paths.ts';
import { readPausedReason } from './pause.ts';
import { m } from './read-model.messages.ts';
import type { JournalEvent, LoopState } from './read-model-types.ts';
import { isAsking, roles } from './rules/shared.ts';
import { orderScope, readPaused } from './snapshot.ts';
import {
  backstubeView,
  integrateTarget,
  pickWorkflow,
  resolveWorkflows,
  type WorkflowDef,
} from './workflows.ts';

export type {
  AttentionKind,
  FailureKind,
  JournalEvent,
  LoopState,
  MergeJobKind,
  OrderKind,
  OrderState,
  RunStatus,
  StepStatus,
} from './read-model-types.ts';

export type ReadModelInput = {
  homes: Homes;
  backlog: string;
  ctx: ResolvedContext;
  lock?: LockOptions;
  /**
   * Der Backlog-Snapshot, wie ihn `openSnapshot(ctx)` liefert, etwa der zuletzt ausgelieferte
   * eines Live-Watchers (`ui.md` §2.4.2); fehlt er, lädt ihn das Lesemodell aus der Arbeitskopie.
   */
  snapshot?: BacklogSnapshot;
  /** Schicht statt der offenen bzw. jüngsten; eine unbekannte ID ist `not_found`. */
  shift?: string;
  /** Testhaken: wird nach dem ersten Lesen aus `state.db` aufgerufen (innerhalb der Lese-Transaktion). */
  afterFirstRead?: () => void;
};

const SETTLED = ['done', 'cancelled', 'rejected'];

const settled = (issue: Issue): boolean => SETTLED.includes(issue.state);

function slotEntries(cfg: LoopConfig, runs: RunRow[]): LoopState['slots'] {
  const identities: [string, 'slot' | 'reviewer' | 'triage'][] = [
    ...cfg.slots.map((h): [string, 'slot'] => [h, 'slot']),
    [cfg.reviewer, 'reviewer'],
    ...(cfg.triage === null ? [] : [[cfg.triage, 'triage'] as [string, 'triage']]),
  ];
  return identities.map(([handle, role]) => {
    // `listRuns` sortiert nach `started_at, id`: der letzte Treffer ist der jüngste.
    const run = runs.filter((r) => r.slot === handle && r.status === 'running').at(-1);
    return run === undefined
      ? { handle, role }
      : { handle, role, issue: run.issue_id, phase: run.phase, run: run.id };
  });
}

const MINUTE_MS = 60_000;

function mergeEntry(j: MergeJobRow): LoopState['merges'][number] {
  return {
    id: j.id,
    issue: j.issue_id,
    kind: j.kind,
    repo: j.repo,
    target: j.target,
    status: j.status,
    ...(j.step === null ? {} : { step: j.step }),
    ...(j.started_at === null ? {} : { started_at: j.started_at }),
    ...(j.new_sha === null ? {} : { new_sha: j.new_sha }),
    created_at: j.created_at,
    updated_at: j.updated_at,
  };
}

function runEntry(r: RunRow, cfg: LoopConfig): LoopState['runs'][number] {
  // Wie die Engine: Nur ein laufender Run mit `asking_since` fragt.
  const until = isAsking(r)
    ? new Date(Date.parse(r.asking_since as string) + cfg.questions.live_wait_min * MINUTE_MS)
    : undefined;
  return {
    id: r.id,
    issue: r.issue_id,
    phase: r.phase,
    slot: r.slot,
    harness: r.harness,
    status: r.status,
    started_at: r.started_at,
    heartbeat_at: r.heartbeat_at,
    ...(r.ended_at === null ? {} : { ended_at: r.ended_at }),
    ...(until === undefined ? {} : { asking_until: until.toISOString() }),
    ...(r.resumed_from === null ? {} : { resumed_from: r.resumed_from }),
  };
}

function roundEntry(f: FailureRow): LoopState['rounds'][number] {
  return {
    issue: f.issue_id,
    round: f.round,
    kind: f.kind,
    fingerprint: f.fingerprint,
    ...(f.feedback === null ? {} : { feedback: f.feedback }),
    ...(f.merge_job_id === null ? {} : { merge_job: f.merge_job_id }),
    created_at: f.created_at,
  };
}

/**
 * Queues je Repo und Ziel. `running` nur bei einem Job auf `running`; `pending` sind die wartenden Jobs
 * (ID, Issue, Art) in ID-Reihenfolge; `last_merge` ist der zuletzt aktualisierte Job auf `merged`
 * mit Commit (bei gleichem Zeitstempel der mit der größeren ID) und fehlt, wenn es keinen gibt. Ein
 * Job ohne `new_sha` hat nichts gemergt: ein Doku-Job ohne Änderungen oder einer, dessen Issue die
 * Merge-Phase verlassen hatte (`backstube.md §2.5.5`, Schritt 3).
 */
function queueEntries(db: DatabaseSync, paused: LoopState['paused']): LoopState['queues'] {
  const groups = new Map<string, ReturnType<typeof listMergeJobs>>();
  for (const job of listMergeJobs(db)) {
    const key = JSON.stringify([job.repo, job.target]);
    groups.set(key, [...(groups.get(key) ?? []), job]);
  }
  return [...groups.values()].map((jobs) => {
    const first = jobs[0] as (typeof jobs)[number];
    const running = jobs.find((j) => j.status === 'running');
    const reason = paused.repos.includes(first.repo) ? readPausedReason(db, first.repo) : undefined;
    const merged = jobs
      .filter((j) => j.status === 'merged' && j.new_sha !== null)
      .reduce<(typeof jobs)[number] | undefined>(
        (best, j) =>
          best === undefined ||
          j.updated_at > best.updated_at ||
          (j.updated_at === best.updated_at && j.id > best.id)
            ? j
            : best,
        undefined,
      );
    return {
      repo: first.repo,
      target: first.target,
      paused: paused.all || paused.repos.includes(first.repo),
      ...(reason === undefined ? {} : { paused_reason: reason }),
      ...(running === undefined
        ? {}
        : {
            running: {
              issue: running.issue_id,
              kind: running.kind,
              step: running.step,
              base_sha: running.base_sha,
              started_at: running.started_at,
              ...(running.verify_started_at === null
                ? {}
                : { verify_started_at: running.verify_started_at }),
            },
          }),
      pending: jobs
        .filter((j) => j.status === 'pending')
        .map((j) => ({ id: j.id, issue: j.issue_id, kind: j.kind })),
      ...(merged === undefined
        ? {}
        : {
            last_merge: {
              issue: merged.issue_id,
              new_sha: merged.new_sha as string,
              updated_at: merged.updated_at,
            },
          }),
    };
  });
}

/**
 * Workflow je Issue im Umfang nach `pickWorkflow`, der Regel der Engine: Issue, Proposal-Bezug,
 * Auftrag, Host-Config. Als Auftrag zählt wie in `orderOf` (`rules/shared.ts`) der aktive oder
 * hängende mit der kleinsten ID, in dessen Umfang das Issue liegt. Ein Workflow, den
 * `resolveWorkflows` nicht kennt, hielte das Issue an; es fehlt dann. Liest nichts nach.
 */
function issueWorkflows(
  scopeIds: string[],
  all: Map<string, Issue>,
  orderIssues: { order: OrderRow; ids: string[] }[],
  cfg: LoopConfig,
  workflows: Map<string, WorkflowDef>,
): Record<string, string> {
  const orderOf = new Map<string, OrderRow>();
  for (const { order, ids } of [...orderIssues].sort((a, b) => a.order.id - b.order.id)) {
    if (order.state !== 'active' && order.state !== 'stuck') continue;
    for (const id of ids) if (!orderOf.has(id)) orderOf.set(id, order);
  }
  const out: Record<string, string> = {};
  for (const id of scopeIds) {
    const issue = all.get(id) as Issue;
    const { workflow } = pickWorkflow(backstubeView(issue), orderOf.get(id), cfg);
    if (workflows.has(workflow)) out[id] = workflow;
  }
  return out;
}

/** So viele Schichten nennt `shifts`; jede ältere bleibt über ihre ID erreichbar. */
const SHIFT_LIMIT = 50;

/**
 * Die Schicht für `shift` und `shifts` (`backstube.md §2.14`): die gewählte, sonst die offene, sonst
 * die jüngste. Eine Datenbank der Version 2 hat keine Schicht-Tabellen und damit keine Schicht.
 */
function shiftEntries(
  db: DatabaseSync | undefined,
  allOrders: OrderRow[],
  id: string | undefined,
): { shift?: LoopState['shift']; shifts: LoopState['shifts'] } {
  const tables = db !== undefined && hasShiftTables(db);
  const newest = tables ? listShifts(db, SHIFT_LIMIT) : [];
  // Die offene ist immer die jüngste: Eine neue beginnt erst, wenn sie geendet hat.
  const pick: ShiftRow | undefined =
    id === undefined
      ? (newest.find((s) => s.ended_at === null) ?? newest[0])
      : tables
        ? getShift(db, id)
        : undefined;
  if (id !== undefined && pick === undefined) throw new BackeError('not_found', m.unknownShift(id));
  const all =
    pick === undefined || newest.some((s) => s.id === pick.id) ? newest : [...newest, pick];
  const ended = (s: ShiftRow) => (s.ended_at === null ? {} : { ended_at: s.ended_at });
  const counts =
    db === undefined || all.length === 0
      ? new Map<string, number>()
      : countShiftIssues(
          db,
          all.map((s) => s.id),
        );
  const members = db === undefined || pick === undefined ? [] : listShiftIssues(db, pick.id);
  return {
    ...(pick === undefined
      ? {}
      : {
          shift: {
            id: pick.id,
            started_at: pick.started_at,
            ...ended(pick),
            issues: members.map((i) => ({
              id: i.issue_id,
              seen_at: i.seen_at,
              ...(i.settled_at === null ? {} : { settled_at: i.settled_at }),
            })),
          },
        }),
    shifts: all.map((s) => ({
      id: s.id,
      started_at: s.started_at,
      ...ended(s),
      issues: counts.get(s.id) ?? 0,
      // Aufträge, deren Laufzeit die der Schicht schneidet; ISO-Strings sortieren lexikografisch.
      orders: allOrders
        .filter(
          (o) =>
            o.created_at <= (s.ended_at ?? '\uffff') && (o.ended_at ?? '\uffff') >= s.started_at,
        )
        .map((o) => o.id),
    })),
  };
}

/** Je gezeigtem Issue die Phase aus `integrate_return:<issue>` (`backstube.md §2.6.1`). */
function integrateReturns(db: DatabaseSync, shown: Set<string>): Record<string, string> {
  const prefix = integrateReturnKey('');
  const out: Record<string, string> = {};
  for (const key of kvKeys(db, prefix)) {
    const issue = key.slice(prefix.length);
    const phase = kvGet(db, key);
    if (shown.has(issue) && phase !== undefined) out[issue] = phase;
  }
  return out;
}

/** `instance` samt `last_tick` einer geöffneten `state.db`; ohne Datenbank der Ruhezustand. */
function instanceOf(db: DatabaseSync | undefined, lock?: LockOptions): LoopState['instance'] {
  const instance = db === undefined ? NO_INSTANCE : instanceStatus(db, lock);
  return { ...instance, last_tick: lastTick(db) };
}

/** `last_tick` aus `kv`; ohne Datenbank oder ohne Eintrag `null`. */
function lastTick(db: DatabaseSync | undefined): string | null {
  return db === undefined ? null : (kvGet(db, 'last_tick') ?? null);
}

/**
 * Setzt den Zustand der Backstube zusammen. Ohne `config.jsonc` `undefined`; ohne `state.db`
 * leere Listen, `instance.running: false` und `last_tick: null`. Das Backlog kommt aus
 * `input.snapshot`, sonst aus einem einzigen `openSnapshot` über die Arbeitskopie des Kontexts.
 */
export async function readLoopState(input: ReadModelInput): Promise<LoopState | undefined> {
  const paths = loopPaths(input.homes, input.backlog);
  const cfg = await readLoopConfig(paths.config);
  if (cfg === undefined) return undefined;

  const snapshot = input.snapshot ?? (await openSnapshot(input.ctx)).snapshot;
  const all = new Map<string, Issue>();
  for (const [id, stored] of snapshot.issues) all.set(id, stored.data);

  const db = openStateDbReadOnly(paths.stateDb);
  try {
    // Eine Lese-Transaktion über alle Tabellen: ein WAL-Snapshot, den ein Commit der Engine
    // zwischen zwei Abfragen nicht teilt. Der erste SELECT legt ihn fest.
    db?.exec('BEGIN');
    const allOrders = db === undefined ? [] : listOrders(db);
    input.afterFirstRead?.();
    const scope = new Set<string>();
    const orders: LoopState['orders'] = [];
    const orderIssues: { order: OrderRow; ids: string[] }[] = [];
    for (const order of allOrders) {
      const ids = orderScope(input.ctx, order, snapshot, all).filter((id) => all.has(id));
      orderIssues.push({ order, ids });
      const done = ids.filter((id) => settled(all.get(id) as Issue)).length;
      orders.push({
        id: order.id,
        kind: order.kind,
        ref: order.ref,
        state: order.state,
        open: ids.length - done,
        done,
        issues: [...ids].sort(),
      });
      if (order.state === 'active' || order.state === 'stuck') for (const id of ids) scope.add(id);
    }
    const { shift, shifts } = shiftEntries(db, allOrders, input.shift);
    const roleHandles = roles(cfg);
    for (const [id, issue] of all) {
      if (issue.assignee !== undefined && roleHandles.has(issue.assignee)) scope.add(id);
    }
    const scopeIds = [...scope].sort();
    // Läufe, Runden und Workflows bleiben auch für erledigte Mitglieder der Schicht sichtbar,
    // nachdem ihr Auftrag schon fertig ist.
    const shown = new Set([...scope, ...(shift?.issues.map((i) => i.id) ?? [])]);
    const shownIds = [...shown].sort();

    const runs = db === undefined ? [] : listRuns(db);
    const harness = db === undefined ? undefined : readHarnessPause(db);
    const paused: LoopState['paused'] =
      db === undefined
        ? { all: false, repos: [] }
        : { ...readPaused(db), ...(harness === undefined ? {} : { harness }) };
    const workflows = resolveWorkflows(cfg);
    const denials = db === undefined ? new Map() : listedDenials(db);
    // Wie `heldAtAllowlist` im Planer: jüngster Lauf, Auftrag des Issues (`backstube.md §2.11.2`).
    const allowlist = (issue: Issue) =>
      allowlistHold({
        issue,
        run: runs.filter((r) => r.issue_id === issue.id).at(-1),
        denials,
        cfg,
        workflows,
        order: orderIssues.find((o) => o.ids.includes(issue.id as string))?.order,
      });

    return {
      instance: instanceOf(db, input.lock),
      paused,
      ...(shift === undefined ? {} : { shift }),
      shifts,
      orders,
      workflows: Object.fromEntries(
        [...workflows].map(([name, wf]) => [name, wf.phases.map((p) => p.name)]),
      ),
      integrate_targets: Object.fromEntries(
        [...workflows].flatMap(([name, wf]) => {
          const target = integrateTarget(wf);
          return target === undefined ? [] : [[name, target.name]];
        }),
      ),
      integrate_returns: db === undefined ? {} : integrateReturns(db, shown),
      issue_workflows: issueWorkflows(
        shownIds.filter((id) => all.has(id)),
        all,
        orderIssues,
        cfg,
        workflows,
      ),
      limits: {
        review_rounds: cfg.limits.review_rounds,
        integrate_rounds: cfg.limits.integrate_rounds,
      },
      scope: scopeIds,
      slots: slotEntries(cfg, runs),
      runs: runs.filter((r) => shown.has(r.issue_id)).map((r) => runEntry(r, cfg)),
      merges: db === undefined ? [] : listMergeJobs(db, { issues: shownIds }).map(mergeEntry),
      rounds: db === undefined ? [] : listFailures(db, shownIds).map(roundEntry),
      queues: db === undefined ? [] : queueEntries(db, paused),
      attention: [
        ...scopeIds.flatMap((id) => {
          const issue = all.get(id) as Issue;
          return settled(issue) ? [] : attentionOf(issue, all, cfg, allowlist(issue));
        }),
        ...vetoedAttention(all),
      ],
      triaged: triagedQuestions(all.values(), Date.now()),
    };
  } finally {
    // Schließen beendet die Lese-Transaktion.
    db?.close();
  }
}

/**
 * Die Merge-Queues wie `queues` in `readLoopState`, ohne Backlog-Snapshot und ohne Config; mit
 * `repo` nur die Queues dieses Repos. Ohne `state.db` keine.
 */
export async function readQueues(input: {
  homes: Homes;
  backlog: string;
  repo?: string;
}): Promise<LoopState['queues']> {
  const db = openStateDbReadOnly(loopPaths(input.homes, input.backlog).stateDb);
  if (db === undefined) return [];
  try {
    db.exec('BEGIN');
    if (!hasKvTable(db)) return [];
    const queues = queueEntries(db, readPaused(db));
    return input.repo === undefined ? queues : queues.filter((q) => q.repo === input.repo);
  } finally {
    db.close();
  }
}

const DEFAULT_LIMIT = 50;
const SINCE_LIMIT = 500;

/** `workflowSource` → `workflow_source`; Keys ohne Kleinbuchstaben vor dem Großbuchstaben bleiben. */
const snakeKey = (key: string): string =>
  key.replace(/(?<=[a-z0-9])[A-Z]/g, (c) => `_${c.toLowerCase()}`);

function snakeKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(snakeKeys);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [snakeKey(k), snakeKeys(v)]));
}

/** Die Zeile aus `step_events` ohne ihr Speicherformat (`payload_json`, `*_id`). */
function journalEvent(row: StepEventRow): JournalEvent {
  return {
    id: row.id,
    tick: row.tick,
    issue: row.issue_id,
    run: row.run_id,
    action: row.action,
    rule: row.rule,
    status: row.status,
    payload: row.payload_json === null ? null : snakeKeys(JSON.parse(row.payload_json)),
    created_at: row.created_at,
  };
}

/** Eine Seite des Journals, neueste zuerst (`backstube.md §2.9.2`); ohne `state.db` leer. */
export function readJournalPage(input: {
  homes: Homes;
  backlog: string;
  issue?: string;
  before?: number;
  limit?: number;
}): { events: JournalEvent[]; next_before?: number } {
  const path = loopPaths(input.homes, input.backlog).stateDb;
  if (!existsSync(path)) return { events: [] };
  const db = openStateDbReadOnly(path);
  if (db === undefined) return { events: [] };
  try {
    const page = readJournal(db, {
      ...(input.issue === undefined ? {} : { issue: input.issue }),
      ...(input.before === undefined ? {} : { before: input.before }),
      limit: input.limit ?? DEFAULT_LIMIT,
    });
    return { ...page, events: page.events.map(journalEvent) };
  } finally {
    db.close();
  }
}

/** Journal-Einträge mit `id > after`, älteste zuerst, höchstens `limit` (Standard 500); ohne `state.db` leer. */
export function readJournalSince(input: {
  homes: Homes;
  backlog: string;
  after: number;
  limit?: number;
}): JournalEvent[] {
  const path = loopPaths(input.homes, input.backlog).stateDb;
  if (!existsSync(path)) return [];
  const db = openStateDbReadOnly(path);
  if (db === undefined) return [];
  try {
    return selectStepEventsSince(db, input.after, input.limit ?? SINCE_LIMIT).map(journalEvent);
  } finally {
    db.close();
  }
}

/**
 * Nur `instance` samt `last_tick`, ohne Backlog-Snapshot: der billige Lebendcheck. `undefined`
 * ohne `config.jsonc`; ohne `state.db` der Ruhezustand.
 */
export function readLoopInstance(input: {
  homes: Homes;
  backlog: string;
  lock?: LockOptions;
}): LoopState['instance'] | undefined {
  const paths = loopPaths(input.homes, input.backlog);
  if (!existsSync(paths.config)) return undefined;
  const db = openStateDbReadOnly(paths.stateDb);
  try {
    return instanceOf(db, input.lock);
  } finally {
    db?.close();
  }
}
