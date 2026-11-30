import type { DatabaseSync } from 'node:sqlite';
import { BackeError } from '../core/errors.ts';
import type { RuleId } from './actions.ts';
import {
  deleteStepEventsBefore,
  insertStepEvent,
  type StepEventRow,
  type StepStatus,
  selectStepEvents,
} from './db/tables.ts';

/**
 * Journal der Aktionen (`backstube.md` §2.9.2): Erklärung, keine Wiederherstellungsquelle.
 * Ein `started` ohne Abschluss wird nicht nachgespielt, sondern im nächsten Tick neu bewertet.
 */

/** `rule` ist die ID der Regel aus `backstube.md §2.9.3`, die die Aktion geplant hat. */
export type JournalEntry = {
  tick: number;
  issue_id?: string;
  run_id?: string;
  action: string;
  rule: RuleId;
  payload?: unknown;
};

export type JournalOptions<T = unknown> = {
  /**
   * Leitet für die Abschlusszeile `succeeded` die `issue_id` aus dem Ergebnis ab, wo sie beim
   * Start noch unbekannt war (ein Claim kennt sein Issue erst nach dem Zuschlag).
   */
  issueOf?: (result: T) => string | undefined;
  /** Wird nach dem `started`-Eintrag und vor `fn` aufgerufen (Testhaken für simulierte Abstürze). */
  afterStarted?: () => void;
  /** Zeitquelle für `created_at`; Standard ist die Systemzeit. */
  now?: () => Date;
};

/** Ergebnis von `fn`, wenn die Aktion bewusst nichts getan hat: der Eintrag schließt als `skipped`. */
export class Skipped {
  readonly reason: string;
  constructor(reason: string) {
    this.reason = reason;
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;

function write(
  db: DatabaseSync,
  entry: JournalEntry,
  status: StepStatus,
  payload: unknown,
  now: Date,
): void {
  insertStepEvent(
    db,
    {
      tick: entry.tick,
      issue_id: entry.issue_id ?? null,
      run_id: entry.run_id ?? null,
      action: entry.action,
      rule: entry.rule,
      status,
      payload_json: payload === undefined ? null : JSON.stringify(payload),
    },
    now,
  );
}

function failure(error: unknown): { error: { code?: string; message: string } } {
  const code = error instanceof BackeError ? error.code : undefined;
  const message = error instanceof Error ? error.message : String(error);
  return { error: { ...(code === undefined ? {} : { code }), message } };
}

/**
 * Führt `fn` aus: `started` davor, danach `succeeded` mit dem Ergebnis, `skipped` mit dem Grund,
 * wenn `fn` ein `Skipped` liefert, oder `failed` mit dem Fehler; Fehler werden weitergeworfen.
 */
export async function journaled<T>(
  db: DatabaseSync,
  entry: JournalEntry,
  fn: () => Promise<T>,
  options: JournalOptions<T> = {},
): Promise<T> {
  const now = options.now ?? (() => new Date());
  write(db, entry, 'started', entry.payload, now());
  options.afterStarted?.();
  let result: T;
  try {
    result = await fn();
  } catch (error) {
    write(db, entry, 'failed', failure(error), now());
    throw error;
  }
  if (result instanceof Skipped) write(db, entry, 'skipped', { reason: result.reason }, now());
  else {
    const issue = options.issueOf?.(result);
    write(
      db,
      issue === undefined ? entry : { ...entry, issue_id: issue },
      'succeeded',
      result,
      now(),
    );
  }
  return result;
}

/** Hält fest, dass eine Aktion bewusst nicht ausgeführt wurde. */
export function journalSkip(
  db: DatabaseSync,
  entry: JournalEntry,
  reason: string,
  now: () => Date = () => new Date(),
): void {
  write(db, entry, 'skipped', { reason }, now());
}

/**
 * Hält einen Fehler fest, der außerhalb einer Aktion auftrat (etwa im Sync eines Ticks); der Eintrag
 * trägt denselben Fehler-Payload wie ein `failed` aus `journaled`.
 */
export function journalFailed(
  db: DatabaseSync,
  entry: JournalEntry,
  error: unknown,
  now: () => Date = () => new Date(),
): void {
  write(db, entry, 'failed', failure(error), now());
}

/**
 * Hält ein Ereignis fest, das keine Aktion ist (eine Runtime meldet es zwischen zwei Ticks): ein
 * einziger Eintrag mit seinem Status, ohne `started` (§2.9.2).
 */
export function journalEvent(
  db: DatabaseSync,
  entry: JournalEntry,
  status: Exclude<StepStatus, 'started'>,
  now: () => Date = () => new Date(),
): void {
  write(db, entry, status, entry.payload, now());
}

/** Seite des Journals, neueste zuerst; `next_before` ist nur gesetzt, wenn es weitere ältere Einträge gibt. */
export function readJournal(
  db: DatabaseSync,
  q: { issue?: string; before?: number; limit: number },
): { events: StepEventRow[]; next_before?: number } {
  const rows = selectStepEvents(db, { ...q, limit: q.limit + 1 });
  const events = rows.slice(0, q.limit);
  const last = events.at(-1);
  return rows.length > q.limit && last !== undefined
    ? { events, next_before: last.id }
    : { events };
}

/** Räumt Einträge ab, die älter als `days` Tage sind; liefert die Anzahl gelöschter Zeilen. */
export function pruneJournal(db: DatabaseSync, now: Date, days = 90): number {
  return deleteStepEventsBefore(db, new Date(now.getTime() - days * DAY_MS).toISOString());
}
