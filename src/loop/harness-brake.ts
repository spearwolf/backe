/**
 * Bremse bei systemischen Harness-Fehlern (`backstube.md §2.6.5`): Enden drei Sessions eines
 * Harness in Folge, ohne dass ein Prompt-Turn abgeschlossen wurde, pausiert die Backstube alles,
 * statt Fehlversuch um Fehlversuch auf Issue um Issue zu buchen.
 */
import type { DatabaseSync } from 'node:sqlite';
import { kvDelete, kvGet, kvSet, type RunRow } from './db/tables.ts';
import type { HarnessPause } from './read-model-types.ts';
import { readPaused } from './snapshot.ts';

export type { HarnessPause };

/** So viele gescheiterte Sessions eines Harness in Folge ohne abgeschlossenen Turn ziehen die Bremse. */
export const HARNESS_BRAKE_AFTER = 3;

/** `kv`-Präfix der Runs je Harness, die seit dem letzten Turn ohne Turn gescheitert sind. */
export const HARNESS_DRY_PREFIX = 'harness_dry:';

/** `kv`-Schlüssel des Grunds, aus dem die Bremse alles angehalten hat. */
export const HARNESS_PAUSE_KEY = 'paused_harness';

const dryKey = (harness: string): string => `${HARNESS_DRY_PREFIX}${harness}`;

function dryRuns(db: DatabaseSync, harness: string): string[] {
  try {
    const v = JSON.parse(kvGet(db, dryKey(harness)) ?? '[]') as unknown;
    return Array.isArray(v) ? v.filter((r): r is string => typeof r === 'string') : [];
  } catch {
    return [];
  }
}

function hadTurn(db: DatabaseSync, run: string): boolean {
  return (
    db
      .prepare(
        `SELECT 1 FROM step_events WHERE run_id = ? AND action = 'turn' AND status = 'succeeded' LIMIT 1`,
      )
      .get(run) !== undefined
  );
}

/** Ein Turn von `run` ist abgeschlossen: Sein Harness arbeitet, die Zählung beginnt neu. */
export function harnessTurned(db: DatabaseSync, run: RunRow): void {
  if (run.harness !== null) kvDelete(db, dryKey(run.harness));
}

/**
 * Die Session von `run` ist gescheitert (`failed` oder `stalled`). Hatte sie einen Turn, beginnt
 * die Zählung neu; sonst zählt sie, und die dritte in Folge pausiert alles mit Grund (wie
 * `backe loop pause`; `backe loop resume` hebt beides auf). Liefert den Grund, wenn sie pausiert hat.
 */
export function harnessFailed(db: DatabaseSync, run: RunRow): HarnessPause | undefined {
  const harness = run.harness;
  if (harness === null) return undefined;
  if (hadTurn(db, run.id)) {
    kvDelete(db, dryKey(harness));
    return undefined;
  }
  const runs = [...dryRuns(db, harness), run.id];
  db.exec('BEGIN IMMEDIATE');
  try {
    let reason: HarnessPause | undefined;
    if (runs.length < HARNESS_BRAKE_AFTER) kvSet(db, dryKey(harness), JSON.stringify(runs));
    else {
      reason = { harness, runs };
      kvDelete(db, dryKey(harness));
      kvSet(db, 'paused', JSON.stringify({ ...readPaused(db), all: true }));
      kvSet(db, HARNESS_PAUSE_KEY, JSON.stringify(reason));
    }
    db.exec('COMMIT');
    return reason;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/** Der Grund, aus dem die Bremse alles angehalten hat; fehlt er oder ist er kaputt, `undefined`. */
export function readHarnessPause(db: DatabaseSync): HarnessPause | undefined {
  try {
    const v = JSON.parse(kvGet(db, HARNESS_PAUSE_KEY) ?? 'null') as Partial<HarnessPause> | null;
    return typeof v?.harness === 'string' &&
      Array.isArray(v.runs) &&
      v.runs.every((r) => typeof r === 'string')
      ? { harness: v.harness, runs: v.runs }
      : undefined;
  } catch {
    return undefined;
  }
}
