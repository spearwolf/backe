/**
 * Der Snapshot eines Ticks (`backstube.md §2.9.3` Punkt 1): beauftragte und Rollen-Issues aus der
 * Arbeitskopie von `backstube`, die Tabellen der `state.db` und die lebenden Sessions der Runtimes.
 * Gesynct wird vorher (vom Tick); `buildSnapshot` liest nur.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { ResolvedContext } from '../context/resolve.ts';
import type { Issue } from '../core/schemas.ts';
import { listIssues, listIssuesIn } from '../services/issue-list.ts';
import { openSnapshot } from '../services/read.ts';
import type { BacklogSnapshot } from '../store/snapshot.ts';
import { type Denial, listedDenials } from './allowlist-hold.ts';
import type { LoopConfig } from './config.ts';
import {
  type FailureRow,
  kvGet,
  kvKeys,
  listFailures,
  listMergeJobs,
  listOrders,
  listRuns,
  type MergeJobRow,
  OPEN_JOB,
  type OrderRow,
  type RunRow,
} from './db/tables.ts';
import { roles as loopRoles } from './rules/shared.ts';
import type { Runtimes } from './runtime/types.ts';

export type LoopSnapshot = {
  tick: number;
  instanceStartedAt: string;
  orders: OrderRow[];
  /** Alle beobachteten Issues aus der Arbeitskopie von `backstube`. */
  issues: Map<string, Issue>;
  /** Auftrags-ID → IDs der Issues im Umfang des Auftrags. */
  orderIssues: Map<number, string[]>;
  unblockable: Set<string>;
  /** ID → das Issue, für jedes Ziel in `blocked_by` und `depends_on` und jeden Parent eines beobachteten Issues. */
  blockers: Map<string, Issue>;
  /**
   * Issue-ID → seine Sub-Issues aus dem ganzen Backlog, für jedes beobachtete Issue mit Sub-Issues:
   * Regel 2.6 wartet auch auf Teile außerhalb des Auftrags (`backstube.md §2.5.5`, Punkt 5).
   */
  parts: Map<string, Issue[]>;
  runs: RunRow[];
  /** IDs der Runs, deren Session lebt. */
  live: Set<string>;
  mergeJobs: MergeJobRow[];
  /**
   * IDs der Jobs, deren Ausführungsstrang lebt, festgehalten vor allem anderen: Ein Job, der
   * während des Snapshots endet, zählt damit noch als laufend, auch wenn `mergeJobs` schon seinen
   * Endstand und `issues` noch den Stand davor zeigen.
   */
  activeJobs: Set<number>;
  failures: FailureRow[];
  /** Run-ID → Ablehnungen der Allowlist mit Grund `not_listed` aus dem Journal (`backstube.md §2.11.2`). */
  denials: ReadonlyMap<string, readonly Denial[]>;
  /** IDs eskalierter Zeilen in `failures` aus `kv` `failure_escalated:<id>` (`backstube.md §2.7.4`). */
  escalatedFailures: Set<number>;
  /**
   * Issue-ID → sortierte IDs der offenen Entscheidungen, die die letzte Meldung `question`
   * abgedeckt hat, aus `kv` `ask_seen:<issue>` (`backstube.md §2.9.3` Punkt 2.12).
   */
  askSeen: Map<string, string[]>;
  /** Auftrags-ID → IDs der zuletzt gesehenen hängenden Menge, aus `kv` `stuck_seen:<order>` (`backstube.md §2.3.3`). */
  stuckSeen: Map<number, string[]>;
  paused: { all: boolean; repos: string[] };
  /** Erste Frage → Fehlversuche ihres Bündels, aus `kv` `triage_attempts:<id>` (`backstube.md §2.10.3`). */
  triageAttempts: Map<string, number>;
  /**
   * Run-ID → wie lange Rückfragen des Runs schon offen standen, in ms, aus `kv` `asked_ms:<run>`;
   * die Zeit zählt nicht zu `phase_timeout_min` (`rueckfragen.md §2.4`).
   */
  askedMs: Map<string, number>;
};

export type SnapshotDeps = {
  db: DatabaseSync;
  cfg: LoopConfig;
  runtimes: Runtimes;
  as(role: string): Promise<ResolvedContext>;
  instanceStartedAt: string;
  activeJobs: Set<number>;
};

/** `paused` aus `kv`: `{ all, repos }`; fehlt der Key oder ist er kaputt, ist nichts pausiert. */
export function readPaused(db: DatabaseSync): LoopSnapshot['paused'] {
  const raw = kvGet(db, 'paused');
  if (raw === undefined) return { all: false, repos: [] };
  try {
    const v = JSON.parse(raw) as { all?: unknown; repos?: unknown };
    return {
      all: v.all === true,
      repos: Array.isArray(v.repos)
        ? v.repos.filter((r): r is string => typeof r === 'string')
        : [],
    };
  } catch {
    return { all: false, repos: [] };
  }
}

/**
 * Umfang eines Auftrags einschließlich erledigter, abgebrochener und abgelehnten Issues: Ob ein
 * Auftrag fertig ist, entscheidet sich daran, dass keines mehr offen ist (`backstube.md §2.3.3`).
 * Sprint und Projekt filtert `listIssuesIn` über alle States; ein Issue-Auftrag läuft in-memory
 * breitenweise über die `parent`-Beziehung aus `all`, auch durch erledigte Zwischenebenen. Alles
 * kommt aus `snapshot` (dem Stand, aus dem auch `all` stammt); nichts wird neu geladen.
 */
export function orderScope(
  ctx: ResolvedContext,
  order: Pick<OrderRow, 'kind' | 'ref'>,
  snapshot: BacklogSnapshot,
  all: Map<string, Issue>,
): string[] {
  const ids = (items: { issue: Issue }[]) => items.map((i) => i.issue.id as string);
  switch (order.kind) {
    case 'sprint':
      return ids(
        listIssuesIn(ctx, snapshot, { sprints: [order.ref], states: ['all'], all: true }).items,
      );
    case 'project':
      return ids(
        listIssuesIn(ctx, snapshot, { projects: [order.ref], states: ['all'], all: true }).items,
      );
    case 'issue': {
      const children = new Map<string, string[]>();
      for (const [id, issue] of all) {
        if (issue.parent === undefined) continue;
        children.set(issue.parent, [...(children.get(issue.parent) ?? []), id]);
      }
      const found = [order.ref];
      const seen = new Set(found);
      for (let i = 0; i < found.length; i++) {
        for (const id of children.get(found[i] as string) ?? []) {
          if (seen.has(id)) continue;
          seen.add(id);
          found.push(id);
        }
      }
      return found;
    }
  }
}

async function liveRuns(deps: SnapshotDeps, runs: RunRow[]): Promise<Set<string>> {
  const live = new Set<string>();
  for (const run of runs) {
    if (run.status !== 'running' || run.handle === null || run.harness === null) continue;
    const kind = deps.cfg.harnesses[run.harness]?.runtime;
    const runtime = kind === undefined ? undefined : deps.runtimes[kind];
    if (runtime && (await runtime.alive(run.handle))) live.add(run.id);
  }
  return live;
}

/** `kv`-Präfix der eskalierten Zeilen in `failures` (`backstube.md §2.7.4`, §2.9.1). */
export const FAILURE_ESCALATED_PREFIX = 'failure_escalated:';

function escalatedFailures(db: DatabaseSync): Set<number> {
  const ids = kvKeys(db, FAILURE_ESCALATED_PREFIX).map((k) =>
    Number(k.slice(FAILURE_ESCALATED_PREFIX.length)),
  );
  return new Set(ids.filter((id) => Number.isInteger(id)));
}

/** `kv`-Präfix von `ask_seen:<issue>` (`backstube.md §2.9.3` Punkt 2.12, §2.9.1). */
export const ASK_SEEN_PREFIX = 'ask_seen:';

/** Der Wert von `ask_seen:<issue>`: ein JSON-Array von IDs; ein kaputter Wert gilt als leer. */
export function parseAskSeen(raw: string | undefined): string[] {
  try {
    const v: unknown = JSON.parse(raw ?? '[]');
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export const STUCK_SEEN_PREFIX = 'stuck_seen:';

function stuckSeen(db: DatabaseSync, orders: readonly OrderRow[]): Map<number, string[]> {
  const out = new Map<number, string[]>();
  for (const o of orders) {
    const raw = kvGet(db, `${STUCK_SEEN_PREFIX}${o.id}`);
    if (raw !== undefined) out.set(o.id, parseStuckSeen(raw));
  }
  return out;
}

/** Eine JSON-Liste von IDs; alles andere (etwa ein Hash älterer Fassungen) gilt als leer. */
function parseStuckSeen(raw: string): string[] {
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function askSeen(db: DatabaseSync): Map<string, string[]> {
  return new Map(
    kvKeys(db, ASK_SEEN_PREFIX).map((k) => [
      k.slice(ASK_SEEN_PREFIX.length),
      parseAskSeen(kvGet(db, k)),
    ]),
  );
}

/**
 * Der Auftrag eines Issues, wie `orderOf` ihn im Snapshot eines Ticks findet: der älteste aktive
 * oder hängende, zu dessen Umfang es gehört. Für Prüfungen außerhalb des Ticks (`pickWorkflow`).
 */
export function orderOfIssue(
  ctx: ResolvedContext,
  db: DatabaseSync,
  snapshot: BacklogSnapshot,
  id: string,
): OrderRow | undefined {
  const all = new Map<string, Issue>();
  for (const [key, stored] of snapshot.issues) all.set(key, stored.data);
  return listOrders(db, { state: ['active', 'stuck'] })
    .sort((a, b) => a.id - b.id)
    .find((order) => orderScope(ctx, order, snapshot, all).includes(id));
}

/**
 * Der Sprint, dessen Ziel eine Session für `id` bekommt (`backstube.md §2.8`): der des Auftrags
 * nach `orderOfIssue`, wenn es ein Sprint-Auftrag ist und der Sprint ein Ziel hat (Body nicht
 * leer). Ein Sprint, dem das Issue nur angehört, zählt nicht.
 */
export function goalSprintOf(
  ctx: ResolvedContext,
  db: DatabaseSync,
  snapshot: BacklogSnapshot,
  id: string,
): string | undefined {
  const order = orderOfIssue(ctx, db, snapshot, id);
  if (order?.kind !== 'sprint') return undefined;
  const goal = snapshot.sprints.get(order.ref)?.body ?? '';
  return goal.trim() === '' ? undefined : order.ref;
}

export async function buildSnapshot(deps: SnapshotDeps, tick: number): Promise<LoopSnapshot> {
  const { db, cfg } = deps;
  const activeJobs = new Set(deps.activeJobs);
  const orders = listOrders(db, { state: ['active', 'stuck'] }).sort((a, b) => a.id - b.id);
  const backstube = await deps.as('backstube');
  const { snapshot } = await openSnapshot(backstube);
  const all = new Map<string, Issue>();
  for (const [id, stored] of snapshot.issues) all.set(id, stored.data);

  const issues = new Map<string, Issue>();
  const orderIssues = new Map<number, string[]>();
  for (const order of orders) {
    const ids = orderScope(backstube, order, snapshot, all).filter((id) => all.has(id));
    orderIssues.set(order.id, ids);
    for (const id of ids) issues.set(id, all.get(id) as Issue);
  }

  const roles = loopRoles(cfg);
  for (const [id, issue] of all) {
    if (issue.assignee !== undefined && roles.has(issue.assignee)) issues.set(id, issue);
  }

  // Ein Revert-Job (`backstube.md §2.6.5`, »Rückgängig«) gilt einem erledigten Issue, das weder in
  // einem Auftrag noch bei einer Rolle stehen muss; ohne es übergingen Queue und Regel 2.1 den Job.
  const mergeJobs = listMergeJobs(db);
  for (const j of mergeJobs) {
    const issue = all.get(j.issue_id);
    if (j.kind === 'revert' && OPEN_JOB.includes(j.status) && issue) issues.set(j.issue_id, issue);
  }

  const unblockable = new Set(
    (await listIssues(backstube, { mode: 'unblockable', all: true })).items
      .map((i) => i.issue.id as string)
      .filter((id) => issues.has(id)),
  );

  // Regel 2.5 erkennt eine beantwortete Eskalation am Ersteller des Blockers; Entscheidungen
  // liegen bei Issue-Aufträgen außerhalb des Teilbaums, darum aus `all` statt aus `issues`.
  // Regel 2.11 sieht an den Zielen von `depends_on` und am Parent, ob ein Issue nur auf
  // Hängendes wartet.
  const blockers = new Map<string, Issue>();
  for (const issue of issues.values()) {
    const parent = issue.parent === undefined ? [] : [issue.parent];
    for (const id of [...(issue.blocked_by ?? []), ...(issue.depends_on ?? []), ...parent]) {
      const blocker = all.get(id);
      if (blocker) blockers.set(id, blocker);
    }
  }

  // Ein aufgeteiltes Issue wartet auf alle Teile, auch auf die, die ein Auftrag nicht umfasst.
  const children = new Map<string, Issue[]>();
  for (const issue of all.values()) {
    if (issue.parent === undefined || !issues.has(issue.parent)) continue;
    children.set(issue.parent, [...(children.get(issue.parent) ?? []), issue]);
  }

  const runs = listRuns(db);
  // Die erste Frage eines laufenden Triage-Runs nennt sein Bündel, auch wenn die Triage sie schon
  // an den Menschen gegeben hat (`backstube.md §2.10.3`).
  for (const r of runs) {
    const question = all.get(r.issue_id);
    if (r.status === 'running' && r.slot === cfg.triage && question)
      issues.set(r.issue_id, question);
  }

  return {
    tick,
    instanceStartedAt: deps.instanceStartedAt,
    orders,
    issues,
    orderIssues,
    unblockable,
    blockers,
    parts: children,
    runs,
    live: await liveRuns(deps, runs),
    mergeJobs,
    activeJobs,
    failures: [...issues.keys()].flatMap((id) => listFailures(db, id)),
    escalatedFailures: escalatedFailures(db),
    askSeen: askSeen(db),
    stuckSeen: stuckSeen(db, orders),
    paused: readPaused(db),
    denials: listedDenials(db),
    triageAttempts: triageAttempts(db),
    askedMs: askedMs(db),
  };
}

/** `kv`-Präfix der Fehlversuche eines Triage-Bündels, je erster Frage (`backstube.md §2.10.3`). */
export const TRIAGE_ATTEMPTS_PREFIX = 'triage_attempts:';

/** Ein Wert, der keine Zahl ist, zählt als kein Fehlversuch. */
function triageAttempts(db: DatabaseSync): Map<string, number> {
  return new Map(
    kvKeys(db, TRIAGE_ATTEMPTS_PREFIX).map((k) => {
      const n = Number(kvGet(db, k));
      return [k.slice(TRIAGE_ATTEMPTS_PREFIX.length), Number.isInteger(n) && n > 0 ? n : 0];
    }),
  );
}

/** `kv`-Präfix der Dauer offener Rückfragen je Run (`rueckfragen.md §2.4`). */
export const ASKED_MS_PREFIX = 'asked_ms:';

/**
 * `kv`-Präfix des offenen Aufrufs je Run: die IDs seiner Fragen in Feldreihenfolge, JSON. Jeder
 * Eingang einer Rückfrage des Runs überschreibt ihn; Antwort und Fortsetzung lesen nur diese
 * Fragen (`rueckfragen.md §2.4`, §2.5).
 */
export const ASK_CALL_PREFIX = 'ask_call:';

/** Ein Wert, der keine nicht-negative Zahl ist, zählt als 0. */
function askedMs(db: DatabaseSync): Map<string, number> {
  return new Map(
    kvKeys(db, ASKED_MS_PREFIX).map((k) => {
      const n = Number(kvGet(db, k));
      return [k.slice(ASKED_MS_PREFIX.length), Number.isFinite(n) && n > 0 ? n : 0];
    }),
  );
}
