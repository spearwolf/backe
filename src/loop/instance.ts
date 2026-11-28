import type { DatabaseSync } from 'node:sqlite';
import { type LockOptions, lockHolderLive } from '../context/lock.ts';
import { BackeError } from '../core/errors.ts';
import { kvDelete, kvGet, kvSet } from './db/tables.ts';
import { m } from './instance.messages.ts';

export type InstanceInfo = { host: string; pid: number; started_at: string };

const KEY = 'instance';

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

/** Lebt der eingetragene Halter? Dieselbe Regel wie der Write-Lock von backe (`lockHolderLive`). */
function live(entry: InstanceInfo, opts: LockOptions): boolean {
  return lockHolderLive(
    { pid: entry.pid, time: Date.parse(entry.started_at), host: entry.host },
    opts,
  );
}

/**
 * Trägt `me` als einzige Instanz dieses Hosts ein (backstube.md §2.9.1 »Eine Instanz je Host«).
 * Lebt ein anderer Eintrag, folgt `conflict`; ein toter, ein von vor dem Boot oder ein
 * unlesbarer Eintrag wird übernommen.
 */
export function acquireInstance(db: DatabaseSync, me: InstanceInfo, opts: LockOptions = {}): void {
  const entry = readInstance(db);
  if (entry !== undefined && live(entry, opts)) {
    throw new BackeError('conflict', m.conflict(entry.host, entry.pid), { hint: m.conflictHint });
  }
  kvSet(db, KEY, JSON.stringify(me));
}

/** Läuft eine Instanz? Urteilt wie `acquireInstance`. */
export function instanceStatus(
  db: DatabaseSync,
  opts: LockOptions = {},
): { running: boolean; host: string | null; pid: number | null } {
  const entry = readInstance(db);
  if (entry === undefined || !live(entry, opts)) return { running: false, host: null, pid: null };
  return { running: true, host: entry.host, pid: entry.pid };
}

/** Löscht den Eintrag, aber nur den eigenen. */
export function releaseInstance(db: DatabaseSync, pid: number): void {
  if (readInstance(db)?.pid === pid) kvDelete(db, KEY);
}
