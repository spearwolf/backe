/**
 * Der Reaper (`backstube.md §2.9.4`), beim Start und alle zehn Ticks: beendet Sessions, zu denen
 * kein Run auf `running` gehört, räumt die Scratch-Verzeichnisse erledigter Issues ab und kürzt
 * das Journal. Worktrees und `bs-ask-*`-Sessions kommen mit späteren Modulen dazu.
 */
import { readdir } from 'node:fs/promises';
import { BackeError } from '../core/errors.ts';
import type { State } from '../core/state.ts';
import { openSnapshot } from '../services/read.ts';
import { listRuns } from './db/tables.ts';
import type { EngineDeps } from './execute.ts';
import { type JournalEntry, journaled, pruneJournal } from './journal.ts';

/** States, in denen ein Issue kein Arbeitsverzeichnis mehr braucht. */
const FINISHED: readonly State[] = ['done', 'cancelled', 'rejected'];

export async function reap(deps: EngineDeps): Promise<void> {
  await killOrphans(deps);
  await cleanScratch(deps);
  pruneJournal(deps.db, deps.now());
}

/** Ein Schritt des Reapers mit Journal; ein `BackeError` steht dort und hält ihn nicht an. */
async function step(
  deps: EngineDeps,
  entry: Omit<JournalEntry, 'tick' | 'rule'>,
  fn: () => Promise<void>,
): Promise<void> {
  try {
    await journaled(deps.db, { ...entry, tick: deps.tick, rule: 'reaper' }, fn, { now: deps.now });
  } catch (error) {
    if (!(error instanceof BackeError)) throw error;
  }
}

/**
 * Handles aus `runtime.list()`, die kein Run auf `running` trägt, gehören zu einem beendeten Run
 * oder einer früheren Instanz → `kill` (`SIGTERM`, dann `SIGKILL`, macht die Runtime).
 */
async function killOrphans(deps: EngineDeps): Promise<void> {
  const owned = new Set(
    listRuns(deps.db, { status: ['running'] }).flatMap((r) =>
      r.handle === null ? [] : [r.handle],
    ),
  );
  for (const [kind, runtime] of Object.entries(deps.runtimes)) {
    if (runtime === undefined) continue;
    for (const handle of await runtime.list()) {
      if (owned.has(handle)) continue;
      await step(deps, { action: 'kill', payload: { runtime: kind, handle } }, () =>
        runtime.kill(handle),
      );
    }
  }
}

/** Namen der Verzeichnisse unter `scratch/`; ohne `scratch/` keine. */
async function scratchDirs(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir, { withFileTypes: true }))
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/**
 * Scratch-Verzeichnisse von Issues auf `done`, `cancelled` oder `rejected` → `workdirs.cleanup`.
 * Was die Arbeitskopie von `backstube` nicht kennt, bleibt liegen: Es könnte einem Issue gehören,
 * das sie erst mit dem nächsten Sync sieht.
 */
async function cleanScratch(deps: EngineDeps): Promise<void> {
  const dirs = await scratchDirs(deps.paths.scratch);
  if (dirs.length === 0) return;
  const { snapshot } = await openSnapshot(await deps.as('backstube'));
  for (const id of dirs) {
    const state = snapshot.issues.get(id)?.data.state;
    if (state === undefined || !FINISHED.includes(state)) continue;
    await step(deps, { action: 'cleanup', issue_id: id, payload: { issue: id } }, () =>
      deps.workdirs.cleanup(id),
    );
  }
}
