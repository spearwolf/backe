import type { DatabaseSync } from 'node:sqlite';
import { type LockOptions, lockHolderLive } from '../context/lock.ts';
import { BackeError } from '../core/errors.ts';
import { kvDelete, kvGet, kvSet } from './db/tables.ts';
import { m } from './instance.messages.ts';

export type InstanceInfo = { host: string; pid: number; started_at: string };

/** Ergebnis von `instanceStatus`: Host und PID gibt es nur bei einer laufenden Instanz. */
export type InstanceStatus =
  | { running: true; host: string; pid: number }
  | { running: false; host: null; pid: null };

/** Der Ruhezustand: keine Instanz. */
export const NO_INSTANCE: InstanceStatus = Object.freeze({ running: false, host: null, pid: null });

const KEY = 'instance';

/** SQLite meldet `SQLITE_BUSY`, wenn eine andere Verbindung die Schreibsperre hält. */
const SQLITE_BUSY = 5;

/** Liest `kv.instance`; unlesbar oder unvollständig zählt als kein Eintrag. */
function readInstance(db: DatabaseSync): InstanceInfo | undefined {
  const raw = kvGet(db, KEY);
  if (raw === undefined) return undefined;
  try {
    const value = JSON.parse(raw) as Partial<InstanceInfo> | null;
    if (
      typeof value?.host === 'string' &&
      Number.isInteger(value.pid) &&
      typeof value.started_at === 'string' &&
      !Number.isNaN(Date.parse(value.started_at))
    ) {
      return value as InstanceInfo;
    }
  } catch {
    // kaputter Eintrag: wird übernommen
  }
  return undefined;
}

/**
 * Lebt der eingetragene Halter? Dieselbe Regel wie der Write-Lock von backe (`lockHolderLive`);
 * eine PID ≤ 0 verwirft dessen `parseHolder` als unbrauchbar, hier gilt sie als tot.
 */
function live(entry: InstanceInfo, opts: LockOptions): boolean {
  if (entry.pid <= 0) return false;
  return lockHolderLive(
    { pid: entry.pid, time: Date.parse(entry.started_at), host: entry.host },
    opts,
  );
}

function busy(error: unknown): boolean {
  return (error as { errcode?: unknown } | null)?.errcode === SQLITE_BUSY;
}

/**
 * Trägt `me` als einzige Instanz dieses Hosts ein (backstube.md §2.9.1 »Eine Instanz je Host«).
 * Lebt ein anderer Eintrag, folgt `conflict`; ein toter, ein von vor dem Boot oder ein
 * unlesbarer Eintrag wird übernommen. Lesen, Prüfen und Schreiben laufen unter der Schreibsperre
 * (`BEGIN IMMEDIATE`), damit nicht zwei gleichzeitige Starts denselben toten Eintrag übernehmen;
 * wer die Sperre nicht bekommt, trifft auf einen parallelen Start und erhält ebenfalls `conflict`.
 */
export function acquireInstance(db: DatabaseSync, me: InstanceInfo, opts: LockOptions = {}): void {
  try {
    db.exec('BEGIN IMMEDIATE');
  } catch (error) {
    if (busy(error)) throw new BackeError('conflict', m.starting, { hint: m.conflictHint });
    throw error;
  }
  try {
    const entry = readInstance(db);
    if (entry !== undefined && live(entry, opts)) {
      throw new BackeError('conflict', m.conflict(entry.host, entry.pid), { hint: m.conflictHint });
    }
    kvSet(db, KEY, JSON.stringify(me));
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/** Läuft eine Instanz? Urteilt wie `acquireInstance`. */
export function instanceStatus(db: DatabaseSync, opts: LockOptions = {}): InstanceStatus {
  const entry = readInstance(db);
  if (entry === undefined || !live(entry, opts)) return NO_INSTANCE;
  return { running: true, host: entry.host, pid: entry.pid };
}

/** Löscht den Eintrag, aber nur den eigenen. */
export function releaseInstance(db: DatabaseSync, pid: number): void {
  if (readInstance(db)?.pid === pid) kvDelete(db, KEY);
}
