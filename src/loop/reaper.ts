/**
 * Der Reaper (`backstube.md §2.9.4`), beim Start und alle zehn Ticks: beendet Prozessgruppen, zu
 * denen kein laufender Run dieser Instanz gehört, räumt die Arbeitsverzeichnisse erledigter Issues
 * ab (Worktrees nach der Regel aus §2.5.3, Scratch) und kürzt Journal und Logs. `bs-ask-*`-Sessions
 * kommen mit den Rückfrage-Sessions über Remote Control dazu (§4.2).
 */
import { readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { BackeError } from '../core/errors.ts';
import type { Issue } from '../core/schemas.ts';
import type { State } from '../core/state.ts';
import { openSnapshot } from '../services/read.ts';
import type { BacklogSnapshot } from '../store/snapshot.ts';
import { kvDelete, kvKeys, listRuns, type RunRow } from './db/tables.ts';
import { clearPrepareFailures, type EngineDeps } from './execute.ts';
import { isNotFound } from './fs-errors.ts';
import { type JournalEntry, journaled, journalFailed, pruneJournal } from './journal.ts';
import { resumeVetoesKey } from './park.ts';
import { ASK_CALL_PREFIX, ASKED_MS_PREFIX } from './snapshot.ts';
import { errnoText } from './workdirs.ts';
import { backstubeView } from './workflows.ts';

/** States, in denen ein Issue kein Arbeitsverzeichnis mehr braucht. */
const FINISHED: readonly State[] = ['done', 'cancelled', 'rejected'];

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Wie weit der Reaper bei beendeten Runs nach einer noch lebenden Gruppe sucht. Er läuft beim
 * Start und alle zehn Ticks; eine Gruppe, die einen Tag lang jeden Lauf überstanden hätte, gibt
 * es nicht, und je kürzer das Fenster, desto seltener trifft eine alte PGID auf eine neue Gruppe.
 * Die Grenze hält den Lauf außerdem unabhängig von der Länge der Historie.
 */
const ENDED_WITHIN_MS = DAY_MS;

/** So lange nach dem Ende eines Runs gilt sein Arbeitsverzeichnis noch als benutzt. */
const JUST_ENDED_MS = 60_000;

/** Präfix der Fehlschlag-Zähler von `prepare` in `kv` (`execute.ts`). */
const PREPARE_FAILURES = 'prepare_failures:';

/** Das Issue eines Schlüssels `prepare_failures:<issue>:<phase>`. */
const failureIssue = (key: string): string =>
  key.slice(PREPARE_FAILURES.length).split(':')[0] as string;

/** Alter, ab dem ein Session-Log wegfällt; wie beim Journal (`pruneJournal`). */
const LOG_TTL_MS = 90 * DAY_MS;

/**
 * Was der Reaper je Engine-Instanz behält: Handles, deren Gruppe schon als beendet galt (sie wird
 * nie wieder geprüft, eine wiederverwendete PGID nie signalisiert), und Aufräumversuche
 * (`<id>:<keepBranch>`), damit einer, der nie gelingen kann, nicht alle zehn Ticks wiederkommt.
 */
export type ReaperMemory = { gone: Set<string>; cleaned: Set<string> };

export function reaperMemory(): ReaperMemory {
  return { gone: new Set(), cleaned: new Set() };
}

export async function reap(deps: EngineDeps): Promise<void> {
  await killOrphans(deps);
  await killLeftovers(deps);
  await cleanWorkdirs(deps);
  await pruneLogs(deps);
  pruneJournal(deps.db, deps.now());
  forgetAskedMs(deps);
  await forgetAskCalls(deps);
  await forgetResumeVetoes(deps);
}

/**
 * `asked_ms:<run>` zählt nur für die Frist eines laufenden Runs (`rueckfragen.md §2.4`); für jeden
 * anderen, auch einen, den es nicht mehr gibt, fällt der Schlüssel weg.
 */
function forgetAskedMs(deps: EngineDeps): void {
  const running = new Set(listRuns(deps.db, { status: ['running'] }).map((r) => r.id));
  for (const key of kvKeys(deps.db, ASKED_MS_PREFIX)) {
    if (!running.has(key.slice(ASKED_MS_PREFIX.length))) kvDelete(deps.db, key);
  }
}

/**
 * `ask_call:<run>` braucht ein laufender Run (Antwort im Live-Fenster) und ein geparkter, den der
 * nächste Start seines offenen Issues fortsetzen kann: Er ist dessen `backstube.session`
 * (`rueckfragen.md §2.5`). Für jeden anderen fällt der Schlüssel weg.
 */
async function forgetAskCalls(deps: EngineDeps): Promise<void> {
  const keys = kvKeys(deps.db, ASK_CALL_PREFIX);
  if (keys.length === 0) return;
  const runs = new Map(
    listRuns(deps.db, { status: ['running', 'parked'] }).map((r) => [r.id, r] as const),
  );
  const parked = keys.some((k) => runs.get(k.slice(ASK_CALL_PREFIX.length))?.status === 'parked');
  const snapshot = parked ? (await openSnapshot(await deps.as('backstube'))).snapshot : undefined;
  for (const key of keys) {
    const run = runs.get(key.slice(ASK_CALL_PREFIX.length));
    const issue = run === undefined ? undefined : snapshot?.issues.get(run.issue_id)?.data;
    const resumable =
      issue !== undefined &&
      !FINISHED.includes(issue.state) &&
      backstubeView(issue).session === run?.id;
    if (run?.status !== 'running' && !resumable) kvDelete(deps.db, key);
  }
}

/**
 * `resume_vetoes:<issue>` braucht nur ein unerledigtes Issue, dessen nächster Start die Vetos in
 * den Fortsetzungs-Prompt legt (`rueckfragen.md §2.7`); für ein erledigtes oder fehlendes fällt
 * der Schlüssel weg.
 */
async function forgetResumeVetoes(deps: EngineDeps): Promise<void> {
  const prefix = resumeVetoesKey('');
  const keys = kvKeys(deps.db, prefix);
  if (keys.length === 0) return;
  const { snapshot } = await openSnapshot(await deps.as('backstube'));
  for (const key of keys) {
    const issue = snapshot.issues.get(key.slice(prefix.length))?.data;
    if (issue === undefined || FINISHED.includes(issue.state)) kvDelete(deps.db, key);
  }
}

/**
 * Führt `fn` aus; ein `BackeError` steht als `failed` im Journal und liefert `undefined`. Für
 * Schritte, die im Erfolgsfall keinen Eintrag wert sind (Suche nach Spuren, Logs).
 */
async function quietly<T>(
  deps: EngineDeps,
  action: string,
  fn: () => Promise<T>,
): Promise<T | undefined> {
  try {
    return await fn();
  } catch (error) {
    if (!(error instanceof BackeError)) throw error;
    journalFailed(deps.db, { tick: deps.tick, action, rule: 'reaper' }, error, deps.now);
    return undefined;
  }
}

/** Ein Schritt des Reapers mit Journal; ein `BackeError` steht dort und hält ihn nicht an. */
async function step(
  deps: EngineDeps,
  entry: Omit<JournalEntry, 'tick' | 'rule'>,
  fn: () => Promise<unknown>,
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
    if (handle === null || harness === null || deps.reaper.gone.has(handle)) continue;
    if (deps.cfg.harnesses[harness]?.runtime !== 'acp') continue;
    try {
      if (!(await runtime.alive(handle))) {
        deps.reaper.gone.add(handle);
        continue;
      }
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
 * Issues, deren Arbeitsverzeichnis noch benutzt wird: mit einem Run auf `running` oder einem
 * jüngsten Run, dessen Session laut Runtime noch lebt (etwa während der Frist nach `SIGTERM`).
 */
async function inUse(deps: EngineDeps, ids: Set<string>): Promise<Set<string>> {
  const used = new Set<string>();
  const latest = new Map<string, RunRow>();
  for (const run of listRuns(deps.db, { issues: [...ids] })) {
    if (run.status === 'running') used.add(run.issue_id);
    // `listRuns` sortiert nach `started_at`: Der letzte je Issue ist der jüngste.
    latest.set(run.issue_id, run);
  }
  const now = deps.now().getTime();
  for (const [id, run] of latest) {
    if (used.has(id)) continue;
    // Eben beendet: Die eigene Session gilt für `alive` schon als tot, während ihre Gruppe noch
    // die Frist nach `SIGTERM` (30 s) hat; die 60 s decken sie ab.
    if (run.ended_at !== null && now - Date.parse(run.ended_at) < JUST_ENDED_MS) {
      used.add(id);
      continue;
    }
    if (run.handle === null || run.harness === null) continue;
    const kind = deps.cfg.harnesses[run.harness]?.runtime;
    const runtime = kind === undefined ? undefined : deps.runtimes[kind];
    if (runtime === undefined) continue;
    try {
      if (await runtime.alive(run.handle)) used.add(id);
    } catch (error) {
      if (!(error instanceof BackeError)) throw error;
      // Unklar ist nicht frei: Das Verzeichnis bleibt bis zum nächsten Lauf.
      used.add(id);
    }
  }
  return used;
}

/**
 * Arbeitsverzeichnisse und Branches von Issues auf `done`, `cancelled` oder `rejected` →
 * `workdirs.cleanup` (`backstube.md §2.5.3`, Punkt 2): nach `done` samt Branch, sonst bleibt der
 * Branch, bis der Sprint des Issues geschlossen ist. Ein Issue ohne Verzeichnis, dessen Branch
 * bleiben soll, hat nichts zu tun, ebenso eines, dessen Verzeichnis noch benutzt wird (`inUse`),
 * auch von einer Triage-Session zu einer seiner Fragen.
 * Was die Arbeitskopie von `backstube` nicht kennt, bleibt liegen: Es könnte einem Issue gehören,
 * das sie erst mit dem nächsten Sync sieht. Jeder Versuch geschieht je Instanz einmal; verschwindet
 * das Issue aus den Spuren, ist er gelungen und wird vergessen.
 */
async function cleanWorkdirs(deps: EngineDeps): Promise<void> {
  const traces = await quietly(deps, 'traces', () => deps.workdirs.traces());
  if (traces === undefined) return;
  const { dirs, branches } = traces;
  const ids = new Set([...dirs, ...branches]);
  const counted = new Set(kvKeys(deps.db, PREPARE_FAILURES).map(failureIssue));
  for (const key of deps.reaper.cleaned) {
    if (!ids.has(key.slice(0, key.lastIndexOf(':')))) deps.reaper.cleaned.delete(key);
  }
  if (ids.size === 0 && counted.size === 0) return;
  const { snapshot } = await openSnapshot(await deps.as('backstube'));
  // Zähler von `prepare` eines erledigten Issues gelten nicht mehr (`execute.ts`).
  for (const id of counted) {
    const state = snapshot.issues.get(id)?.data.state;
    if (state !== undefined && FINISHED.includes(state)) clearPrepareFailures(deps, id);
  }
  const due: { id: string; keepBranch: boolean }[] = [];
  for (const id of ids) {
    const issue = snapshot.issues.get(id)?.data;
    if (issue === undefined) continue;
    if (!FINISHED.includes(issue.state)) {
      // Wieder offen: Ein späteres Ende ist ein neuer Versuch.
      deps.reaper.cleaned.delete(`${id}:true`);
      deps.reaper.cleaned.delete(`${id}:false`);
      continue;
    }
    const keepBranch = issue.state !== 'done' && !sprintClosed(issue, snapshot);
    if (!dirs.has(id) && (keepBranch || !branches.has(id))) continue;
    if (deps.reaper.cleaned.has(`${id}:${keepBranch}`)) continue;
    due.push({ id, keepBranch });
  }
  if (due.length === 0) return;
  // Eine Triage-Session liest im Arbeitsverzeichnis des fragenden Issues (`backstube.md §2.10.3`);
  // ihr Run steht an der Frage. Ist die Frage in Benutzung, ist es auch das Verzeichnis.
  const askers = new Map<string, string>();
  const dueIds = new Set(due.map((d) => d.id));
  for (const [qid, q] of snapshot.issues) {
    const by = q.data.props?.['backstube.asked_by'];
    if (typeof by === 'string' && dueIds.has(by)) askers.set(qid, by);
  }
  const used = await inUse(deps, new Set([...dueIds, ...askers.keys()]));
  for (const [qid, by] of askers) if (used.has(qid)) used.add(by);
  for (const { id, keepBranch } of due) {
    if (used.has(id)) continue;
    deps.reaper.cleaned.add(`${id}:${keepBranch}`);
    // Im `succeeded` steht jeder gelöschte Branch mit seinem Commit: wiederherstellbar per
    // `git branch <branch> <sha>`, solange der Commit nicht aufgeräumt ist.
    await step(
      deps,
      { action: 'cleanup', issue_id: id, payload: { issue: id, keepBranch } },
      async () => ({ branches: await deps.workdirs.cleanup(id, { keepBranch }) }),
    );
  }
}

/** Logs unter `<logs>/`, die seit `LOG_TTL_MS` nicht mehr geschrieben wurden. */
async function pruneLogs(deps: EngineDeps): Promise<void> {
  await quietly(deps, 'prune_logs', async () => {
    const dir = deps.paths.logs;
    const cutoff = deps.now().getTime() - LOG_TTL_MS;
    for (const name of await logFiles(dir)) {
      const file = join(dir, name);
      try {
        if ((await stat(file)).mtimeMs < cutoff) await rm(file, { force: true });
      } catch (error) {
        // Inzwischen fort (etwa von Hand gelöscht): nichts zu tun, die übrigen gehen weiter.
        if (isNotFound(error)) continue;
        throw fsError(file, error);
      }
    }
  });
}

/** Dateinamen in `dir`; fehlt es, keine. */
async function logFiles(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir, { withFileTypes: true }))
      .filter((d) => d.isFile())
      .map((d) => d.name);
  } catch (error) {
    if (isNotFound(error)) return [];
    throw fsError(dir, error);
  }
}

const fsError = (path: string, error: unknown): BackeError =>
  new BackeError('unexpected', `${path}: ${errnoText(error)}`);
