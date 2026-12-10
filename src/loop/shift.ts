import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isSettled, type State } from '../core/state.ts';
import {
  endShift,
  insertShift,
  insertShiftIssue,
  LIVE_ORDER,
  listMergeJobs,
  listOrders,
  listRuns,
  listShiftIssues,
  openShift,
  setShiftIssueSettled,
} from './db/tables.ts';

/** Ein Auftrag `active` oder `stuck` oder ein Run oder Merge-Job auf `running` (`backstube.md §2.9.1`). */
export function hasWork(db: DatabaseSync): boolean {
  return (
    listOrders(db, { state: [...LIVE_ORDER] }).length > 0 ||
    listRuns(db, { status: ['running'] }).length > 0 ||
    listMergeJobs(db, { status: ['running'] }).length > 0
  );
}

function inTransaction(db: DatabaseSync, body: () => void): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    body();
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/**
 * Tick-Anfang: Bei Arbeit und ohne offene Schicht beginnt eine; ihre Mitglieder sind die offenen
 * Issues, die ein Tick sieht, und bleiben es auch, wenn sie den Scope verlassen. `settled_at`
 * hält die erste Beobachtung als erledigt fest und fällt, wenn das Issue wieder aufgeht.
 * Geschrieben wird nur, was sich ändert.
 */
export function recordShift(
  db: DatabaseSync,
  issues: ReadonlyMap<string, { state: State }>,
  now: Date,
  newId: () => string = randomUUID,
): void {
  inTransaction(db, () => {
    const stamp = now.toISOString();
    let shift = openShift(db);
    if (shift === undefined) {
      if (!hasWork(db)) return;
      shift = insertShift(db, newId(), stamp);
    }
    const members = new Map(listShiftIssues(db, shift.id).map((r) => [r.issue_id, r]));
    for (const [id, { state }] of issues) {
      const settled = isSettled(state);
      const member = members.get(id);
      if (member === undefined) {
        if (!settled) insertShiftIssue(db, shift.id, id, stamp);
      } else if (settled && member.settled_at === null) {
        setShiftIssueSettled(db, shift.id, id, stamp);
      } else if (!settled && member.settled_at !== null) {
        setShiftIssueSettled(db, shift.id, id, null);
      }
    }
  });
}

/** Tick-Ende und `stop`: Die offene Schicht endet, sobald keine Arbeit mehr da ist. */
export function closeShiftIfIdle(db: DatabaseSync, now: Date): void {
  // Ohne offene Schicht keine Schreibsperre; in der Transaktion wird erneut geprüft.
  if (openShift(db) === undefined) return;
  inTransaction(db, () => {
    const shift = openShift(db);
    if (shift !== undefined && !hasWork(db)) endShift(db, shift.id, now.toISOString());
  });
}
