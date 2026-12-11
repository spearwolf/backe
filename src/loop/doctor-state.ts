/**
 * Der Zustandsteil von `backe loop doctor` (`backstube.md §2.15`): Befunde am Stand von `state.db`
 * und Backlog, je mit dem Befehl, der sie behebt. Ohne `fix` schreibt er nichts; mit `fix` schließt
 * er nur, was ohne Instanz nicht mehr laufen kann, und fasst kein Issue im Backlog an. Zurückgeben
 * ist Sache von `reset.ts`.
 */
import { existsSync } from 'node:fs';
import type { LockOptions } from '../context/lock.ts';
import type { Homes } from '../context/paths.ts';
import type { ResolvedContext } from '../context/resolve.ts';
import { isSettled } from '../core/state.ts';
import type { DoctorCheck } from '../services/doctor.ts';
import { openSnapshot } from '../services/read.ts';
import type { BacklogSnapshot } from '../store/snapshot.ts';
import type { LoopConfig } from './config.ts';
import { hasKvTable, hasShiftTables, openStateDbPlain, openStateDbReadOnly } from './db/open.ts';
import { SCHEMA_VERSION } from './db/schema.ts';
import {
  endShift,
  kvGet,
  listMergeJobs,
  listRuns,
  openShift,
  type ShiftRow,
  updateMergeJob,
  updateRun,
} from './db/tables.ts';
import { isDecision } from './decision-read.ts';
import { m } from './doctor-state.messages.ts';
import { instanceStatus } from './instance.ts';
import { journalEvent } from './journal.ts';
import { loopPaths } from './paths.ts';
import { type LoopState, readLoopState } from './read-model.ts';
import { loopRoles } from './setup.ts';
import { hasWork, inTransaction } from './shift.ts';

export type StateInput = {
  ctx: ResolvedContext;
  homes: Homes;
  /** Die gültige Config; ohne sie meldet die Einrichtung `loop.config`, und es gibt nichts zu lesen. */
  cfg: LoopConfig;
  /** Der Snapshot, den der Aufrufer schon geladen hat; sonst lädt ihn der Zustandsteil. */
  snapshot?: BacklogSnapshot;
  fix?: boolean;
  lock?: LockOptions;
  now?: () => Date;
};

type Fixed = { runs: string[]; jobs: number[]; shift: boolean };

const check = (
  id: string,
  status: DoctorCheck['status'],
  detail: string,
  hint?: string,
): DoctorCheck => ({ id, status, detail, ...(hint === undefined ? {} : { hint }) });

/** node:sqlite meldet Fehler der Datei mit diesem Code; alles andere ist ein Fehler im Code. */
const sqliteError = (error: unknown): boolean =>
  (error as { code?: unknown } | null)?.code === 'ERR_SQLITE_ERROR';

/**
 * `--fix` am Zustand: Ohne lebende Instanz gehen Runs auf `running` mit Handle auf `killed` (Regel
 * 2.8 startet die Phase danach ohne Fehlversuch, `overruledRun`), Merge-Jobs auf `running` zurück
 * auf `pending`, und eine offene Schicht ohne Arbeit endet. Ein Run ohne Handle bleibt: Regel 2.8
 * erkennt ihn nur auf `running` als nie gestartet. Öffnet die Datei ohne Migration und nur im
 * aktuellen Schema; die Prüfung auf die Instanz liegt in derselben Transaktion wie das Schreiben.
 */
function fixState(stateDb: string, lock: LockOptions | undefined, now: () => Date): Fixed {
  const fixed: Fixed = { runs: [], jobs: [], shift: false };
  const db = openStateDbPlain(stateDb);
  if (db === undefined) return fixed;
  try {
    if (!hasKvTable(db) || kvGet(db, 'schema_version') !== String(SCHEMA_VERSION)) return fixed;
    const at = now();
    inTransaction(db, () => {
      if (instanceStatus(db, lock).running) return;
      const tick = Number(kvGet(db, 'tick') ?? 0);
      for (const r of listRuns(db, { status: ['running'] })) {
        if (r.handle === null) continue;
        updateRun(db, r.id, { status: 'killed', ended_at: at.toISOString() });
        journalEvent(
          db,
          { tick, issue_id: r.issue_id, run_id: r.id, action: 'close_run', rule: 'doctor' },
          'succeeded',
          () => at,
        );
        fixed.runs.push(r.id);
      }
      for (const j of listMergeJobs(db, { status: ['running'] })) {
        updateMergeJob(db, j.id, { status: 'pending', step: null }, at);
        fixed.jobs.push(j.id);
      }
      const shift = openShift(db);
      if (shift !== undefined && !hasWork(db)) {
        endShift(db, shift.id, at.toISOString());
        fixed.shift = true;
      }
    });
    return fixed;
  } finally {
    db.close();
  }
}

/** Was nur `state.db` weiß: alle laufenden Runs und Merge-Jobs und die verwaiste Schicht. */
function readRows(stateDb: string): {
  runs: string[];
  jobs: number[];
  shift?: ShiftRow;
  idle: boolean;
} {
  const db = openStateDbReadOnly(stateDb);
  if (db === undefined) return { runs: [], jobs: [], idle: false };
  try {
    const shift = hasShiftTables(db) ? openShift(db) : undefined;
    return {
      runs: listRuns(db, { status: ['running'] }).map((r) => r.id),
      jobs: listMergeJobs(db, { status: ['running'] }).map((j) => j.id),
      ...(shift === undefined ? {} : { shift }),
      idle: shift !== undefined && !hasWork(db),
    };
  } finally {
    db.close();
  }
}

/** Der nächste Schritt je Art aus `attention` (`backstube.md §2.14`). */
function attentionHint(a: LoopState['attention'][number], config: string): string {
  if (a.kind === 'allowlist') return m.allowlistHint(config, a.issue);
  return a.decision === undefined ? m.resumeHint(a.issue) : m.decideHint(a.decision, a.issue);
}

export async function checkState(input: StateInput): Promise<DoctorCheck[]> {
  const paths = loopPaths(input.homes, input.ctx.backlog.value);
  const { cfg } = input;
  if (!existsSync(paths.stateDb)) return [check('loop.state', 'ok', m.noDb)];

  let fixed: Fixed = { runs: [], jobs: [], shift: false };
  let rows: ReturnType<typeof readRows>;
  let st: LoopState;
  const snapshot = input.snapshot ?? (await openSnapshot(input.ctx)).snapshot;
  try {
    if (input.fix === true) {
      fixed = fixState(paths.stateDb, input.lock, input.now ?? (() => new Date()));
    }
    rows = readRows(paths.stateDb);
    st = (await readLoopState({
      homes: input.homes,
      backlog: input.ctx.backlog.value,
      ctx: input.ctx,
      snapshot,
      ...(input.lock === undefined ? {} : { lock: input.lock }),
    })) as LoopState;
  } catch (error) {
    if (!sqliteError(error)) throw error;
    return [check('loop.state', 'warn', m.unreadable((error as Error).message), m.unreadableHint)];
  }

  const { running } = st.instance;
  const checks: DoctorCheck[] = [
    check(
      'loop.state.instance',
      'ok',
      st.instance.running && st.instance.host !== null && st.instance.pid !== null
        ? m.instanceRunning(st.instance.host, st.instance.pid)
        : m.instanceStopped(st.instance.last_tick),
    ),
  ];

  const live = st.orders.filter((o) => o.state === 'active' || o.state === 'stuck');
  const orders = live.map((o) => m.order(o));
  if (live.length === 0) checks.push(check('loop.state.orders', 'ok', m.ordersNone));
  else if (running) checks.push(check('loop.state.orders', 'ok', m.ordersLive(orders)));
  else checks.push(check('loop.state.orders', 'warn', m.ordersIdle(orders), m.ordersHint));

  if (running || rows.runs.length === 0) {
    const ok =
      fixed.runs.length > 0
        ? m.runsFixed(fixed.runs)
        : rows.runs.length === 0
          ? m.runsNone
          : m.runsLive(rows.runs.length);
    checks.push(check('loop.state.runs', 'ok', ok));
  } else {
    checks.push(check('loop.state.runs', 'warn', m.runsStale(rows.runs), m.runsHint));
  }

  if (running || rows.jobs.length === 0) {
    const ok =
      fixed.jobs.length > 0
        ? m.mergesFixed(fixed.jobs)
        : rows.jobs.length === 0
          ? m.mergesNone
          : m.mergesLive(rows.jobs.length);
    checks.push(check('loop.state.merges', 'ok', ok));
  } else {
    checks.push(check('loop.state.merges', 'warn', m.mergesStale(rows.jobs), m.mergesHint));
  }

  if (rows.shift === undefined) {
    checks.push(check('loop.state.shift', 'ok', fixed.shift ? m.shiftFixed : m.shiftNone));
  } else if (rows.idle) {
    checks.push(
      check(
        'loop.state.shift',
        'warn',
        m.shiftIdle(rows.shift.id, rows.shift.started_at),
        m.shiftHint,
      ),
    );
  } else {
    checks.push(check('loop.state.shift', 'ok', m.shiftOpen(rows.shift.id, rows.shift.started_at)));
  }

  const paused = [
    ...(st.paused.all ? [m.pausedAll] : []),
    ...st.paused.repos.map((repo) => m.pausedRepo(repo)),
    ...(st.paused.harness === undefined ? [] : [m.pausedHarness(st.paused.harness.harness)]),
  ];
  checks.push(
    paused.length === 0
      ? check('loop.state.paused', 'ok', m.pausedNone)
      : check('loop.state.paused', 'warn', m.paused(paused), m.pausedHint),
  );

  const roles = new Set(loopRoles(cfg));
  const ordered = new Set(live.flatMap((o) => o.issues));
  const held = [...snapshot.issues]
    .filter(([id, stored]) => {
      const issue = stored.data;
      return (
        issue.assignee !== undefined &&
        roles.has(issue.assignee) &&
        !isSettled(issue.state) &&
        !isDecision(issue) &&
        !ordered.has(id)
      );
    })
    .map(([id]) => id)
    .sort();
  checks.push(
    held.length === 0
      ? check('loop.state.held', 'ok', m.heldNone)
      : check('loop.state.held', 'warn', m.held(held), m.heldHint),
  );

  for (const a of st.attention) {
    checks.push(
      check(
        `loop.state.issue.${a.issue}`,
        'warn',
        m.attention(a.reason, a.decision_title),
        attentionHint(a, paths.config),
      ),
    );
  }
  return checks;
}
