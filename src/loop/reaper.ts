/**
 * Der Reaper (`backstube.md §2.9.4`), beim Start und alle zehn Ticks: beendet Prozessgruppen, zu
 * denen kein laufender Run dieser Instanz gehört, räumt die Arbeitsverzeichnisse erledigter Issues
 * ab (Worktrees nach der Regel aus §2.5.3, Scratch) und kürzt Journal und Logs. `bs-ask-*`-Sessions
 * kommen mit Modul 5 dazu.
 */
import { readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { BackeError } from '../core/errors.ts';
import type { Issue } from '../core/schemas.ts';
import type { State } from '../core/state.ts';
import { openSnapshot } from '../services/read.ts';
import type { BacklogSnapshot } from '../store/snapshot.ts';
import { listRuns, type RunRow } from './db/tables.ts';
import type { EngineDeps } from './execute.ts';
import { type JournalEntry, journaled, pruneJournal } from './journal.ts';

/** States, in denen ein Issue kein Arbeitsverzeichnis mehr braucht. */
const FINISHED: readonly State[] = ['done', 'cancelled', 'rejected'];

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Wie weit der Reaper bei beendeten Runs nach einer noch lebenden Gruppe sucht. Er läuft beim
 * Start und alle zehn Ticks; eine Gruppe, die eine Woche lang jeden Lauf überstanden hätte, gibt
 * es nicht. Die Grenze hält den Lauf unabhängig von der Länge der Historie.
 */
const ENDED_WITHIN_MS = 7 * DAY_MS;

/** Alter, ab dem ein Session-Log wegfällt; wie beim Journal (`pruneJournal`). */
const LOG_TTL_MS = 90 * DAY_MS;

export async function reap(deps: EngineDeps): Promise<void> {
  await killOrphans(deps);
  await killLeftovers(deps);
  await cleanWorkdirs(deps);
  await pruneLogs(deps);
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
 * dieser Instanz → `kill` (`SIGTERM`, dann `SIGKILL`, macht die Runtime).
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

/**
 * Lebende Gruppen über den gespeicherten Handle: `list()` kennt nur Sessions dieser Instanz und
 * ist nach einem Neustart leer, die Gruppe eines Agents aber kann ihn überleben (Kindprozesse, die
 * `SIGTERM` ignorieren). Gesucht wird bei Runs, die nicht mehr laufen und jüngst endeten, und bei
 * Runs auf `running` einer früheren Instanz, deren Agent mit ihr endete (Regel 2.8, §2.9.3); die
 * Phase startet Regel 2.8 danach neu. Nur `acp`: Eine Rückfrage-Session in tmux übernimmt der
 * Neustart, statt sie zu beenden (§2.9.3 Punkt 2.8).
 */
async function killLeftovers(deps: EngineDeps): Promise<void> {
  const runtime = deps.runtimes.acp;
  if (runtime === undefined) return;
  const since = new Date(deps.now().getTime() - ENDED_WITHIN_MS).toISOString();
  const instance = Date.parse(deps.instanceStartedAt);
  const runs: RunRow[] = [
    ...listRuns(deps.db, { endedSince: since }).filter((r) => r.status !== 'running'),
    ...listRuns(deps.db, { status: ['running'] }).filter(
      (r) => Date.parse(r.started_at) < instance,
    ),
  ];
  for (const run of runs) {
    const { handle, harness } = run;
    if (handle === null || harness === null) continue;
    if (deps.cfg.harnesses[harness]?.runtime !== 'acp') continue;
    try {
      if (!(await runtime.alive(handle))) continue;
    } catch (error) {
      if (!(error instanceof BackeError)) throw error;
      continue;
    }
    const entry = {
      action: 'kill',
      issue_id: run.issue_id,
      run_id: run.id,
      payload: { runtime: 'acp', handle },
    };
    await step(deps, entry, () => runtime.kill(handle));
  }
}

/** Sind alle Sprints des Issues geschlossen? Ohne Sprint nie: Der Branch bleibt stehen. */
function sprintClosed(issue: Issue, snapshot: BacklogSnapshot): boolean {
  const sprints = issue.sprints ?? [];
  return sprints.length > 0 && sprints.every((s) => snapshot.sprints.get(s)?.data.closed === true);
}

/**
 * Arbeitsverzeichnisse und Branches von Issues auf `done`, `cancelled` oder `rejected` →
 * `workdirs.cleanup` (`backstube.md §2.5.3`, Punkt 2): nach `done` samt Branch, sonst bleibt der
 * Branch, bis der Sprint des Issues geschlossen ist. Ein Issue ohne Verzeichnis, dessen Branch
 * bleiben soll, hat nichts zu tun. Was die Arbeitskopie von `backstube` nicht kennt, bleibt
 * liegen: Es könnte einem Issue gehören, das sie erst mit dem nächsten Sync sieht.
 */
async function cleanWorkdirs(deps: EngineDeps): Promise<void> {
  const { dirs, branches } = await deps.workdirs.traces();
  const ids = new Set([...dirs, ...branches]);
  if (ids.size === 0) return;
  const { snapshot } = await openSnapshot(await deps.as('backstube'));
  for (const id of ids) {
    const issue = snapshot.issues.get(id)?.data;
    if (issue === undefined || !FINISHED.includes(issue.state)) continue;
    const keepBranch = issue.state !== 'done' && !sprintClosed(issue, snapshot);
    if (!dirs.has(id) && (keepBranch || !branches.has(id))) continue;
    await step(deps, { action: 'cleanup', issue_id: id, payload: { issue: id, keepBranch } }, () =>
      deps.workdirs.cleanup(id, { keepBranch }),
    );
  }
}

/** Logs unter `<logs>/`, die seit `LOG_TTL_MS` nicht mehr geschrieben wurden. */
async function pruneLogs(deps: EngineDeps): Promise<void> {
  let names: string[];
  try {
    names = (await readdir(deps.paths.logs, { withFileTypes: true }))
      .filter((d) => d.isFile())
      .map((d) => d.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const cutoff = deps.now().getTime() - LOG_TTL_MS;
  for (const name of names) {
    const file = join(deps.paths.logs, name);
    if ((await stat(file)).mtimeMs < cutoff) await rm(file, { force: true });
  }
}
