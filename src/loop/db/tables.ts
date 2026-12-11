import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type {
  FailureKind,
  MergeJobKind,
  MergeJobStatus,
  OrderKind,
  OrderState,
  RunStatus,
  StepStatus,
} from '../read-model-types.ts';

export type {
  FailureKind,
  MergeJobKind,
  MergeJobStatus,
  OrderKind,
  OrderState,
  RunStatus,
  StepStatus,
};

/**
 * Typisierter Zugriff auf die Tabellen von `state.db` (`backstube.md` §2.9.1).
 * Zeilentypen spiegeln die Spalten 1:1 (snake_case), Zeitstempel sind ISO-8601-UTC-Strings,
 * JSON-Spalten bleiben Strings. Nur dieses Modul und seine Nachbarn in `src/loop/db/` enthalten SQL.
 * Schreibende Funktionen mit Zeitstempel nehmen einen optionalen `now`, damit Aufrufer Zeit injizieren können.
 */

export type RunRow = {
  id: string;
  issue_id: string;
  phase: string;
  slot: string;
  harness: string | null;
  cwd: string;
  handle: string | null;
  status: RunStatus;
  started_at: string;
  heartbeat_at: string;
  ended_at: string | null;
  acp_session: string | null;
  resumed_from: string | null;
  asking_since: string | null;
};

export type StepEventRow = {
  id: number;
  tick: number;
  issue_id: string | null;
  run_id: string | null;
  action: string;
  rule: string;
  status: StepStatus;
  payload_json: string | null;
  created_at: string;
};

/** Merge-Jobs, die noch laufen oder laufen werden; die übrigen Status sind Endstände eines Versuchs. */
export const OPEN_JOB: readonly MergeJobStatus[] = ['pending', 'running'];

export type MergeJobRow = {
  id: number;
  issue_id: string;
  kind: MergeJobKind;
  repo: string;
  target: string;
  branch: string;
  status: MergeJobStatus;
  step: string | null;
  started_at: string | null;
  verify_started_at: string | null;
  base_sha: string | null;
  new_sha: string | null;
  push_attempts: number;
  log_ref: string | null;
  created_at: string;
  updated_at: string;
};

export type FailureRow = {
  id: number;
  issue_id: string;
  round: number;
  kind: FailureKind;
  fingerprint: string;
  merge_job_id: number | null;
  feedback: string | null;
  created_at: string;
};

export type OrderRow = {
  id: number;
  kind: OrderKind;
  ref: string;
  level: string | null;
  workflow: string | null;
  target: string | null;
  close: number;
  state: OrderState;
  created_at: string;
  ended_at: string | null;
};

const iso = (now: Date | undefined): string => (now ?? new Date()).toISOString();

/** `WHERE`-Klausel aus Mengenfiltern; ein leerer Filter (`[]`) trifft nichts, `undefined` filtert nicht. */
function where(filters: [column: string, values: readonly string[] | undefined][]): {
  sql: string;
  params: string[];
} {
  const parts: string[] = [];
  const params: string[] = [];
  for (const [column, values] of filters) {
    if (values === undefined) continue;
    parts.push(values.length === 0 ? '0' : `${column} IN (${values.map(() => '?').join(', ')})`);
    params.push(...values);
  }
  return { sql: parts.length === 0 ? '' : ` WHERE ${parts.join(' AND ')}`, params };
}

/**
 * Eine ID-Liste in Stücken: SQLite bindet je Anweisung nur begrenzt viele Variablen, darüber
 * scheitert sie mit `too many SQL variables`.
 */
const CHUNK = 500;

function chunks(ids: readonly string[]): string[][] {
  const out: string[][] = [];
  for (let i = 0; i < ids.length; i += CHUNK) out.push(ids.slice(i, i + CHUNK));
  return out;
}

/** `UPDATE` mit den Spalten des Patches; Spaltennamen werden gegen `allowed` geprüft, nie durchgereicht. */
function update(
  db: DatabaseSync,
  table: string,
  allowed: readonly string[],
  id: string | number,
  patch: Record<string, SQLInputValue>,
): void {
  const columns = Object.keys(patch);
  if (columns.length === 0) return;
  for (const column of columns) {
    if (!allowed.includes(column)) throw new Error(`unknown column for ${table}: ${column}`);
  }
  const set = columns.map((c) => `${c} = ?`).join(', ');
  db.prepare(`UPDATE ${table} SET ${set} WHERE id = ?`).run(
    ...columns.map((c) => patch[c] as SQLInputValue),
    id,
  );
}

// --- runs ---------------------------------------------------------------

/** `id` gibt nur die Wiederaufnahme vor (`backstube.session` eines verlorenen Runs). */
type ResumeColumns = 'acp_session' | 'resumed_from' | 'asking_since';
export type RunInsert = Omit<RunRow, 'id' | 'ended_at' | ResumeColumns> &
  Partial<Pick<RunRow, ResumeColumns>> & { id?: string };
export type RunPatch = Partial<
  Pick<RunRow, 'status' | 'handle' | 'heartbeat_at' | 'ended_at' | 'acp_session' | 'asking_since'>
>;

/** Die kleinste freie ID `bs-<issue>-<phase>-<n>` mit `n ≥ 1`. */
function freeRunId(db: DatabaseSync, issue: string, phase: string): string {
  const prefix = `bs-${issue}-${phase}-`;
  const taken = new Set(
    (
      db.prepare('SELECT id FROM runs WHERE issue_id = ? AND phase = ?').all(issue, phase) as {
        id: string;
      }[]
    ).map((r) => r.id),
  );
  let n = 1;
  while (taken.has(`${prefix}${n}`)) n++;
  return `${prefix}${n}`;
}

/** Legt einen Run an; ohne vorgegebene ID mit der kleinsten freien `bs-<issue>-<phase>-<n>`. */
export function insertRun(db: DatabaseSync, row: RunInsert): RunRow {
  const { id, ...rest } = row;
  const full: RunRow = {
    ...rest,
    id: id ?? freeRunId(db, row.issue_id, row.phase),
    ended_at: null,
    acp_session: row.acp_session ?? null,
    resumed_from: row.resumed_from ?? null,
    asking_since: row.asking_since ?? null,
  };
  db.prepare(
    `INSERT INTO runs (id, issue_id, phase, slot, harness, cwd, handle, status, started_at, heartbeat_at, ended_at, acp_session, resumed_from, asking_since)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    full.id,
    full.issue_id,
    full.phase,
    full.slot,
    full.harness,
    full.cwd,
    full.handle,
    full.status,
    full.started_at,
    full.heartbeat_at,
    full.ended_at,
    full.acp_session,
    full.resumed_from,
    full.asking_since,
  );
  return full;
}

export function updateRun(db: DatabaseSync, id: string, patch: RunPatch): void {
  update(
    db,
    'runs',
    ['status', 'handle', 'heartbeat_at', 'ended_at', 'acp_session', 'asking_since'],
    id,
    patch,
  );
}

/** Die Run-Zeile mit `id`, falls es sie gibt. */
export function getRun(db: DatabaseSync, id: string): RunRow | undefined {
  return db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as RunRow | undefined;
}

/** `endedSince`: nur Runs mit `ended_at` ab diesem Zeitpunkt (ISO). */
export function listRuns(
  db: DatabaseSync,
  filter: { issues?: string[]; status?: RunStatus[]; endedSince?: string } = {},
): RunRow[] {
  const { sql, params } = where([
    ['issue_id', filter.issues],
    ['status', filter.status],
  ]);
  if (filter.endedSince === undefined) {
    return db
      .prepare(`SELECT * FROM runs${sql} ORDER BY started_at, id`)
      .all(...params) as RunRow[];
  }
  const ended = `${sql === '' ? ' WHERE' : `${sql} AND`} ended_at >= ?`;
  return db
    .prepare(`SELECT * FROM runs${ended} ORDER BY started_at, id`)
    .all(...params, filter.endedSince) as RunRow[];
}

// --- step_events ----------------------------------------------------------

export type StepEventInsert = Omit<StepEventRow, 'id' | 'created_at'>;

/** Hängt einen Journal-Eintrag an; liefert dessen `id`. Aufrufer ist allein `journal.ts`. */
export function insertStepEvent(db: DatabaseSync, row: StepEventInsert, now?: Date): number {
  const result = db
    .prepare(
      `INSERT INTO step_events (tick, issue_id, run_id, action, rule, status, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.tick,
      row.issue_id,
      row.run_id,
      row.action,
      row.rule,
      row.status,
      row.payload_json,
      iso(now),
    );
  return Number(result.lastInsertRowid);
}

/** Journal-Einträge absteigend nach `id`, optional eines Issues und nur mit `id < before`. */
export function selectStepEvents(
  db: DatabaseSync,
  q: { issue?: string; before?: number; limit: number },
): StepEventRow[] {
  const parts: string[] = [];
  const params: SQLInputValue[] = [];
  if (q.issue !== undefined) {
    parts.push('issue_id = ?');
    params.push(q.issue);
  }
  if (q.before !== undefined) {
    parts.push('id < ?');
    params.push(q.before);
  }
  const sql = parts.length === 0 ? '' : ` WHERE ${parts.join(' AND ')}`;
  return db
    .prepare(`SELECT * FROM step_events${sql} ORDER BY id DESC LIMIT ?`)
    .all(...params, q.limit) as StepEventRow[];
}

/** Journal-Einträge mit `id > after`, älteste zuerst. */
export function selectStepEventsSince(
  db: DatabaseSync,
  after: number,
  limit: number,
): StepEventRow[] {
  return db
    .prepare('SELECT * FROM step_events WHERE id > ? ORDER BY id ASC LIMIT ?')
    .all(after, limit) as StepEventRow[];
}

/** Löscht Journal-Einträge mit `created_at < cutoff` (ISO-Strings sortieren lexikografisch); liefert die Anzahl. */
export function deleteStepEventsBefore(db: DatabaseSync, cutoff: string): number {
  const result = db.prepare('DELETE FROM step_events WHERE created_at < ?').run(cutoff);
  return Number(result.changes);
}

// --- orders ---------------------------------------------------------------

export type OrderInsert = Pick<OrderRow, 'kind' | 'ref'> &
  Partial<Pick<OrderRow, 'level' | 'workflow' | 'target' | 'close' | 'state'>>;

export function insertOrder(db: DatabaseSync, row: OrderInsert, now?: Date): OrderRow {
  const result = db
    .prepare(
      `INSERT INTO orders (kind, ref, level, workflow, target, close, state, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.kind,
      row.ref,
      row.level ?? null,
      row.workflow ?? null,
      row.target ?? null,
      row.close ?? 1,
      row.state ?? 'active',
      iso(now),
    );
  return db.prepare('SELECT * FROM orders WHERE id = ?').get(result.lastInsertRowid) as OrderRow;
}

/** Aufträge aufsteigend nach `id`; die Reihenfolge ist die Priorität. */
export function listOrders(db: DatabaseSync, filter: { state?: OrderState[] } = {}): OrderRow[] {
  const { sql, params } = where([['state', filter.state]]);
  return db.prepare(`SELECT * FROM orders${sql} ORDER BY id`).all(...params) as OrderRow[];
}

/** Zustände eines Auftrags, der noch zieht (`backstube.md §2.3.3`). */
export const LIVE_ORDER: readonly OrderState[] = ['active', 'stuck'];

export function setOrderState(
  db: DatabaseSync,
  id: number,
  state: OrderState,
  endedAt?: string,
  from?: readonly OrderState[],
): boolean {
  // Mit `from` ändert nur, wer den Zustand noch so vorfindet: Ein paralleles `stop` und ein
  // Abschluss überschreiben einander nicht.
  const guard = from === undefined ? '' : ` AND state IN (${from.map(() => '?').join(', ')})`;
  const result = db
    .prepare(`UPDATE orders SET state = ?, ended_at = ? WHERE id = ?${guard}`)
    .run(state, endedAt ?? null, id, ...(from ?? []));
  return Number(result.changes) > 0;
}

// --- merge_jobs -----------------------------------------------------------

export type MergeJobInsert = Pick<MergeJobRow, 'issue_id' | 'repo' | 'target' | 'branch'> &
  Partial<Pick<MergeJobRow, 'kind' | 'status' | 'step'>>;
export type MergeJobPatch = Partial<
  Omit<MergeJobRow, 'id' | 'issue_id' | 'created_at' | 'updated_at'>
>;

const MERGE_JOB_PATCH_COLUMNS = [
  'kind',
  'repo',
  'target',
  'branch',
  'status',
  'step',
  'started_at',
  'verify_started_at',
  'base_sha',
  'new_sha',
  'push_attempts',
  'log_ref',
];

export function insertMergeJob(db: DatabaseSync, row: MergeJobInsert, now?: Date): MergeJobRow {
  const stamp = iso(now);
  const result = db
    .prepare(
      `INSERT INTO merge_jobs (issue_id, kind, repo, target, branch, status, step, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.issue_id,
      row.kind ?? 'issue',
      row.repo,
      row.target,
      row.branch,
      row.status ?? 'pending',
      row.step ?? null,
      stamp,
      stamp,
    );
  return db
    .prepare('SELECT * FROM merge_jobs WHERE id = ?')
    .get(result.lastInsertRowid) as MergeJobRow;
}

export function listMergeJobs(
  db: DatabaseSync,
  filter: { issues?: string[]; status?: MergeJobStatus[] } = {},
): MergeJobRow[] {
  if (filter.issues !== undefined && filter.issues.length > CHUNK) {
    return chunks(filter.issues)
      .flatMap((issues) => listMergeJobs(db, { ...filter, issues }))
      .sort((a, b) => a.id - b.id);
  }
  const { sql, params } = where([
    ['issue_id', filter.issues],
    ['status', filter.status],
  ]);
  return db.prepare(`SELECT * FROM merge_jobs${sql} ORDER BY id`).all(...params) as MergeJobRow[];
}

/**
 * Löscht einen Merge-Job, der nie zu Ende lief (`backstube.md §2.15`); Zeilen in `failures`, die
 * auf ihn zeigen, räumt der Aufrufer vorher ab.
 */
export function deleteMergeJob(db: DatabaseSync, id: number): void {
  db.prepare('DELETE FROM merge_jobs WHERE id = ?').run(id);
}

/** Ändert die Spalten des Patches und setzt `updated_at`. */
export function updateMergeJob(
  db: DatabaseSync,
  id: number,
  patch: MergeJobPatch,
  now?: Date,
): void {
  update(db, 'merge_jobs', [...MERGE_JOB_PATCH_COLUMNS, 'updated_at'], id, {
    ...patch,
    updated_at: iso(now),
  });
}

// --- failures -------------------------------------------------------------

export type FailureInsert = Pick<FailureRow, 'issue_id' | 'round' | 'kind' | 'fingerprint'> &
  Partial<Pick<FailureRow, 'merge_job_id' | 'feedback'>>;

export function insertFailure(db: DatabaseSync, row: FailureInsert, now?: Date): FailureRow {
  const result = db
    .prepare(
      `INSERT INTO failures (issue_id, round, kind, fingerprint, merge_job_id, feedback, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.issue_id,
      row.round,
      row.kind,
      row.fingerprint,
      row.merge_job_id ?? null,
      row.feedback ?? null,
      iso(now),
    );
  return db
    .prepare('SELECT * FROM failures WHERE id = ?')
    .get(result.lastInsertRowid) as FailureRow;
}

/** Setzt `feedback` einer Zeile: Die `integrate`-Runde für sie hat begonnen (`backstube.md §2.7.1`). */
export function setFailureFeedback(db: DatabaseSync, id: number, feedback: string): void {
  db.prepare('UPDATE failures SET feedback = ? WHERE id = ?').run(feedback, id);
}

/**
 * Fehlschläge eines Issues aufsteigend nach `round`. Eine Liste geht in einer Abfrage je Stück,
 * dort nach `issue_id`, dann `round`; eine sortierte Liste liefert so alles nach Issue sortiert.
 */
export function listFailures(db: DatabaseSync, issue: string | readonly string[]): FailureRow[] {
  return chunks(typeof issue === 'string' ? [issue] : issue).flatMap((ids) => {
    const { sql, params } = where([['issue_id', ids]]);
    return db
      .prepare(`SELECT * FROM failures${sql} ORDER BY issue_id, round, id`)
      .all(...params) as FailureRow[];
  });
}

/** Löscht die Fingerprint-Historie eines Issues (`backe loop doctor --reset`, `backstube.md §2.15`). */
export function deleteFailures(db: DatabaseSync, issue: string): void {
  db.prepare('DELETE FROM failures WHERE issue_id = ?').run(issue);
}

// --- shifts ---------------------------------------------------------------

export type ShiftRow = { id: string; started_at: string; ended_at: string | null };
export type ShiftIssueRow = {
  shift_id: string;
  issue_id: string;
  seen_at: string;
  settled_at: string | null;
};

/** Legt eine Schicht an; scheitert, solange eine andere offen ist (`backstube.md` §2.9.1). */
export function insertShift(db: DatabaseSync, id: string, startedAt: string): ShiftRow {
  db.prepare('INSERT INTO shifts (id, started_at) VALUES (?, ?)').run(id, startedAt);
  return { id, started_at: startedAt, ended_at: null };
}

export function openShift(db: DatabaseSync): ShiftRow | undefined {
  return db.prepare('SELECT * FROM shifts WHERE ended_at IS NULL').get() as ShiftRow | undefined;
}

export function getShift(db: DatabaseSync, id: string): ShiftRow | undefined {
  return db.prepare('SELECT * FROM shifts WHERE id = ?').get(id) as ShiftRow | undefined;
}

/**
 * Die Schichten, neueste zuerst, mit `limit` nur so viele; bei gleichem `started_at` die zuletzt
 * angelegte zuerst, denn die UUID sagt nichts über die Reihenfolge.
 */
export function listShifts(db: DatabaseSync, limit = -1): ShiftRow[] {
  return db
    .prepare(
      'SELECT id, started_at, ended_at FROM shifts ORDER BY started_at DESC, rowid DESC LIMIT ?',
    )
    .all(limit) as ShiftRow[];
}

export function endShift(db: DatabaseSync, id: string, endedAt: string): void {
  db.prepare('UPDATE shifts SET ended_at = ? WHERE id = ?').run(endedAt, id);
}

/** Nimmt das Issue in die Schicht auf; `false`, wenn es schon Mitglied war (`seen_at` bleibt). */
export function insertShiftIssue(
  db: DatabaseSync,
  shiftId: string,
  issueId: string,
  seenAt: string,
): boolean {
  const { changes } = db
    .prepare('INSERT OR IGNORE INTO shift_issues (shift_id, issue_id, seen_at) VALUES (?, ?, ?)')
    .run(shiftId, issueId, seenAt);
  return Number(changes) > 0;
}

export function setShiftIssueSettled(
  db: DatabaseSync,
  shiftId: string,
  issueId: string,
  settledAt: string | null,
): void {
  db.prepare('UPDATE shift_issues SET settled_at = ? WHERE shift_id = ? AND issue_id = ?').run(
    settledAt,
    shiftId,
    issueId,
  );
}

/** Mitglieder einer Schicht nach `seen_at`, dann `issue_id`. */
export function listShiftIssues(db: DatabaseSync, shiftId: string): ShiftIssueRow[] {
  return db
    .prepare('SELECT * FROM shift_issues WHERE shift_id = ? ORDER BY seen_at, issue_id')
    .all(shiftId) as ShiftIssueRow[];
}

/**
 * Die Zahl der Mitglieder je Schicht aus `ids`, in einer Abfrage; eine Schicht ohne Mitglieder
 * fehlt. Die Liste ist kurz (die gelisteten Schichten, `backstube.md §2.14`), ohne Stücke.
 */
export function countShiftIssues(db: DatabaseSync, ids: readonly string[]): Map<string, number> {
  const { sql, params } = where([['shift_id', ids]]);
  const rows = db
    .prepare(`SELECT shift_id, COUNT(*) AS n FROM shift_issues${sql} GROUP BY shift_id`)
    .all(...params) as { shift_id: string; n: number }[];
  return new Map(rows.map((r) => [r.shift_id, r.n]));
}

// --- kv -------------------------------------------------------------------

export function kvGet(db: DatabaseSync, key: string): string | undefined {
  const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as
    | { value: string }
    | undefined;
  return row?.value;
}

/**
 * Steht in `kv`, solange die Rekonstruktion einer neu angelegten `state.db` aussteht; so holt
 * ein späterer Start sie nach, wenn der erste vorher scheitert. Wer `state.db` neu anlegt, ohne
 * die Runs selbst zu rekonstruieren (etwa die Notbremse), setzt den Key.
 */
export const RECONSTRUCT_KEY = 'reconstruct_runs';

export function kvSet(db: DatabaseSync, key: string, value: string): void {
  db.prepare(
    'INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, value);
}

export function kvDelete(db: DatabaseSync, key: string): void {
  db.prepare('DELETE FROM kv WHERE key = ?').run(key);
}

/** Schlüssel, die mit `prefix` beginnen (wörtlich, ohne `LIKE`-Muster), sortiert. */
export function kvKeys(db: DatabaseSync, prefix: string): string[] {
  return (
    db
      .prepare('SELECT key FROM kv WHERE substr(key, 1, length(?)) = ? ORDER BY key')
      .all(prefix, prefix) as { key: string }[]
  ).map((r) => r.key);
}

/** Löscht alle Schlüssel, die mit `prefix` beginnen (ohne `LIKE`-Muster: wörtlich). */
export function kvDeletePrefix(db: DatabaseSync, prefix: string): void {
  db.prepare('DELETE FROM kv WHERE substr(key, 1, length(?)) = ?').run(prefix, prefix);
}

/** Zählt den Wert unter `key` um 1 hoch (fehlend zählt als 0) und liefert ihn. */
export function kvIncr(db: DatabaseSync, key: string): number {
  const row = db
    .prepare(
      `INSERT INTO kv (key, value) VALUES (?, '1')
       ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)
       RETURNING value`,
    )
    .get(key) as { value: string };
  return Number(row.value);
}
