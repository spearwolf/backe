import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Issue } from '../core/schemas.ts';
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
import { isDecision } from './decision-read.ts';
import type { LoopSnapshot } from './snapshot.ts';

/** Ein Auftrag `active` oder `stuck` oder ein Run oder Merge-Job auf `running` (`backstube.md §2.9.1`). */
export function hasWork(db: DatabaseSync): boolean {
  return (
    listOrders(db, { state: [...LIVE_ORDER] }).length > 0 ||
    listRuns(db, { status: ['running'] }).length > 0 ||
    listMergeJobs(db, { status: ['running'] }).length > 0
  );
}

/** `body` in einer Schreibtransaktion; wirft es, bleibt nichts davon stehen. */
export function inTransaction(db: DatabaseSync, body: () => void): void {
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
 * Was die Schicht aus einem Snapshot sieht: seine Issues und die Entscheidungen in ihrem
 * `blocked_by`, offen wie beantwortet. Eine Rückfrage an den Menschen hat keinen Parent und liegt
 * darum außerhalb eines Issue-Auftrags; so wird sie doch Mitglied und bekommt mit ihrer Antwort
 * `settled_at`, solange das fragende Issue noch auf sie zeigt (`backstube.md §2.9.3`).
 */
export function shiftIssues(s: Pick<LoopSnapshot, 'issues' | 'blockers'>): Map<string, Issue> {
  const out = new Map(s.issues);
  for (const issue of s.issues.values()) {
    for (const id of issue.blocked_by ?? []) {
      const blocker = s.blockers.get(id);
      if (blocker !== undefined && isDecision(blocker)) out.set(id, blocker);
    }
  }
  return out;
}

/**
 * Tick-Anfang: Bei Arbeit und ohne offene Schicht beginnt eine; ihre Mitglieder sind die offenen
 * Issues, die ein Tick sieht, und bleiben es auch, wenn sie den Scope verlassen. `settled_at`
 * hält die erste Beobachtung als erledigt fest und fällt, wenn das Issue wieder aufgeht.
 * Geschrieben wird nur, was sich ändert; ohne offene Schicht und ohne Arbeit auch keine Sperre.
 */
export function recordShift(
  db: DatabaseSync,
  issues: ReadonlyMap<string, { state: State }>,
  now: Date,
  newId: () => string = randomUUID,
): void {
  if (openShift(db) === undefined && !hasWork(db)) return;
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
