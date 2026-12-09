/**
 * Parken einer Session mit offener Rückfrage (`rueckfragen.md §2.5`): Die Session endet ohne
 * Antwort, der Run geht auf `parked`, das Arbeits-Issue auf `backstube.status: waiting`, der Slot
 * ist frei. Die Zeit der offenen Rückfrage merkt sich `kv` `asked_ms:<run>` (§2.4).
 */
import type { Expect } from './actions.ts';
import { editProps, writeIssue } from './backlog-writes.ts';
import { getRun, kvGet, kvSet, updateRun } from './db/tables.ts';
import { type EngineDeps, harnessOf, runtimeFor } from './execute.ts';
import { ASKED_MS_PREFIX } from './snapshot.ts';

/** Phasen-Status, die das Parken auf `waiting` setzt; jeder andere bleibt, wie er ist. */
const PARKED_FROM: readonly unknown[] = ['asking', 'running'];

/**
 * Parkt den Run `run`: eine lebende Session (`handle`) per `runtime.park`, dann die Run-Zeile, dann
 * der Status des Issues, nur solange es dasteht wie geplant (`expect`).
 */
export async function parkRun(
  deps: EngineDeps,
  t: { issue: string; run: string; handle?: string; expect?: Expect },
): Promise<void> {
  if (t.handle !== undefined) await runtimeFor(deps, harnessOf(deps, t.run)).park(t.handle);
  const now = deps.now();
  // Run und Zähler in einer Transaktion: Ein Abbruch dazwischen verlöre sonst die Zeit.
  deps.db.exec('BEGIN IMMEDIATE');
  try {
    const since = getRun(deps.db, t.run)?.asking_since ?? null;
    updateRun(deps.db, t.run, {
      status: 'parked',
      ended_at: now.toISOString(),
      asking_since: null,
    });
    if (since !== null) {
      const key = `${ASKED_MS_PREFIX}${t.run}`;
      const before = Number(kvGet(deps.db, key) ?? 0) || 0;
      kvSet(deps.db, key, String(before + Math.max(0, now.getTime() - Date.parse(since))));
    }
    deps.db.exec('COMMIT');
  } catch (error) {
    deps.db.exec('ROLLBACK');
    throw error;
  }
  await writeIssue(deps, t, (issue) =>
    PARKED_FROM.includes(issue.props?.['backstube.status'])
      ? editProps(issue, { 'backstube.status': 'waiting' })
      : [],
  );
}
