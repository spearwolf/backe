/**
 * Buchführung des Parkens einer Session mit offener Rückfrage (`rueckfragen.md §2.5`): Der Run geht
 * auf `parked`, das Arbeits-Issue auf `backstube.status: waiting`, der Slot ist frei. Die Session
 * beendet der Aufrufer vorher per `runtime.park`.
 */
import type { Expect } from './actions.ts';
import { editProps, type WriteDeps, writeIssue } from './backlog-writes.ts';
import { updateRun } from './db/tables.ts';
import type { EngineDeps } from './execute.ts';

/** Phasen-Status, die das Parken auf `waiting` setzt; jeder andere bleibt, wie er ist. */
const PARKED_FROM: readonly unknown[] = ['asking', 'running'];

/**
 * Parkt den Run `run`, dann den Status des Issues, nur solange es dasteht wie geplant (`expect`).
 * `asked_ms` schreibt das Parken nicht: Ein geparkter Run läuft nie wieder, die Fortsetzung ist
 * ein neuer Run, dessen Frist ab seinem eigenen Start zählt.
 */
export async function parkRun(
  deps: Pick<EngineDeps, 'db' | 'now'> & WriteDeps,
  t: { issue: string; run: string; expect?: Expect },
): Promise<void> {
  updateRun(deps.db, t.run, {
    status: 'parked',
    ended_at: deps.now().toISOString(),
    asking_since: null,
  });
  await writeIssue(deps, t, (issue) =>
    PARKED_FROM.includes(issue.props?.['backstube.status'])
      ? editProps(issue, { 'backstube.status': 'waiting' })
      : [],
  );
}
