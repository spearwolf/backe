/**
 * Der Hintergrund-Sync (backe.md §2.16.2) samt Debounce über `sync.lock` und `sync.dirty`, sein
 * Start nach Writes und beim Lesen (§2.16.3) und der Sync-Status mit seiner Kopfzeile.
 */
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { lockHeld, withFileLock } from '../context/lock.ts';
import { type ResolvedContext, requireWriter } from '../context/resolve.ts';
import { userConfigPath } from '../context/user-config.ts';
import { BackeError } from '../core/errors.ts';
import { syncLineParts } from '../core/sync-line.ts';
import { git } from '../git/exec.ts';
import { resolveCommit } from '../git/history.ts';
import { readLocalState } from '../git/local-state.ts';
import { exists } from '../store/files.ts';
import { BACKLOG_CONFIG } from '../store/layout.ts';
import { m } from './background.messages.ts';
import { isoNow } from './env.ts';
import {
  effectiveMode,
  errorParts,
  logLine,
  logPath,
  scheduleSync,
  syncRemote,
} from './schedule.ts';
import { type SyncDeps, type SyncOutcome, syncHeld, syncNow } from './sync.ts';
import {
  type ConflictEntry,
  listConflicts,
  readSyncState,
  rotateSyncLog,
  type SyncState,
  syncFile,
} from './sync-state.ts';
import { requireHeadConfig } from './write.ts';

export { type SpawnFn, scheduleSync, spawnDetached } from './schedule.ts';

/**
 * `backe sync --background` (backe.md §2.16.2): versucht `sync.lock` genau einmal. Gehalten →
 * `sync.dirty` anlegen und den Lock noch einmal versuchen; ist er dann immer noch gehalten, prüft
 * sein Halter das Flag nachweislich nach dem Setzen (in seiner Schleife oder nach der Freigabe),
 * und der Prozess endet (`deferred`). Mit dem Lock: Runden, solange `sync.dirty` nach einer Runde
 * wieder existiert; nach der Freigabe wird `sync.dirty` noch einmal geprüft und bei Bedarf erneut
 * der Lock versucht — das schließt die Lücke zwischen letzter Prüfung und Freigabe. Fehler einer
 * Runde stehen in `sync.json` und als Zeile `<iso> <code>: <message>` in `sync.log`, Hinweise als
 * `<iso> notice: <message>`. Wirft nie.
 */
export async function runBackground(
  ctx: ResolvedContext,
  deps: SyncDeps = {},
): Promise<{ rounds: number; deferred: boolean }> {
  const now = deps.now ?? (() => new Date());
  let log: string | undefined;
  const record = (code: string, message: string) => logLine(log, isoNow(now()), code, message);
  /** Eine Runde; liefert, ob sie gezählt wird (ohne Remote läuft keine). */
  const round = async (): Promise<number> => {
    try {
      // Die Hinweise landen nur in `sync.log`: Warnungen bleiben für den Vordergrund offen.
      const out = await syncHeld(ctx, deps, { unseen: true });
      for (const notice of out.notices) await record('notice', notice);
      return out.skipped === undefined ? 1 : 0;
    } catch (err) {
      const { code, message } = errorParts(err);
      await record(code, message);
      return 1;
    }
  };

  let rounds = 0;
  try {
    log = await logPath(ctx.backlog.workingCopy);
    if (log !== undefined) rotateSyncLog(log);
    const { workingCopy: wc } = requireWriter(ctx);
    const lock = await syncFile(wc, 'sync.lock');
    const dirty = await syncFile(wc, 'sync.dirty');
    /** Mit dem Lock alle fälligen Runden; `false`, wenn ein anderer ihn hält. */
    const turn = async (): Promise<boolean> => {
      let acquired = false;
      try {
        await withFileLock(
          lock,
          async () => {
            acquired = true;
            do {
              await rm(dirty, { force: true });
              rounds += await round();
            } while (await exists(dirty));
            await deps.hooks?.beforeRelease?.();
          },
          { ...deps.lock, timeoutMs: 0 },
        );
        return true;
      } catch (err) {
        if (acquired || !(err instanceof BackeError) || err.code !== 'conflict') throw err;
        return false;
      }
    };
    let busy = false;
    for (;;) {
      if (await turn()) {
        busy = false;
        if (!(await exists(dirty))) return { rounds, deferred: false };
        continue;
      }
      await deps.hooks?.lockBusy?.();
      await writeFile(dirty, '');
      if (busy) return { rounds, deferred: true };
      busy = true;
    }
  } catch (err) {
    const { code, message } = errorParts(err);
    await record(code, message);
    return { rounds, deferred: false };
  }
}

/**
 * Frische vor dem Lesen (backe.md §2.16.3): `force` (`--sync`) dreht eine blockierende Runde, deren
 * Fehler den Befehl abbricht; sonst startet bei Bedarf der Hintergrund-Sync, ohne je zu werfen.
 */
export async function freshen(
  ctx: ResolvedContext,
  opts: { force: boolean },
  deps: SyncDeps = {},
): Promise<SyncOutcome | undefined> {
  if (opts.force) return syncNow(ctx, deps);
  await scheduleSync(ctx, 'read', deps);
  return undefined;
}

export type SyncStatus = {
  /** URL des Git-Remotes `sync.remote`; ohne ihn `undefined`. */
  remote: string | undefined;
  mode: 'auto' | 'manual';
  unpushed: number;
  /** `sync.lock` wird von einem lebenden Prozess gehalten. */
  running: boolean;
  state: SyncState;
  conflicts: ConflictEntry[];
};

/**
 * Lokale Commits, die das Remote noch nicht hat: ab `upstream`; ohne ihn ab dem
 * Remote-Tracking-Ref, ohne den ab `verified`, ohne den alle.
 */
async function countUnpushed(wc: string, remote: string, branch: string): Promise<number> {
  const base =
    (await readLocalState(wc, 'upstream')) ??
    (await resolveCommit(wc, `refs/remotes/${remote}/${branch}`).catch(() => undefined)) ??
    (await readLocalState(wc, 'verified'));
  const range = base === undefined ? 'HEAD' : `${base}..HEAD`;
  const { stdout } = await git(['rev-list', '--count', range], { cwd: wc });
  return Number(stdout.trim());
}

/**
 * Zustand des Syncs der Arbeitskopie (`backe sync status`, Kopfzeile). Mit `line` nur, was die
 * Kopfzeile zeigt: Ungepushtes zählt sie nur nach einem Fehler oder im Modus `manual`
 * (`syncLineParts`), sonst bleibt `unpushed` 0.
 */
export async function syncStatus(
  ctx: ResolvedContext,
  deps: Pick<SyncDeps, 'lock'> = {},
  opts: { line?: boolean } = {},
): Promise<SyncStatus> {
  const wc = ctx.backlog.workingCopy;
  if (wc === undefined) {
    throw new BackeError('usage', m.noUserResolved, {
      hint: m.noUserResolvedHint(userConfigPath(ctx.homes.backeHome)),
    });
  }
  if (!(await exists(join(wc, BACKLOG_CONFIG)))) {
    throw new BackeError('not_found', m.noWorkingCopy(wc), {
      hint: m.noWorkingCopyHint,
    });
  }
  const config = await requireHeadConfig(wc);
  const remote = await syncRemote(wc, config.sync.remote);
  const mode = effectiveMode(ctx, config);
  const state = await readSyncState(wc);
  const shown = opts.line !== true || mode === 'manual' || state.last_error != null;
  return {
    remote,
    mode,
    unpushed:
      remote === undefined || !shown
        ? 0
        : await countUnpushed(wc, config.sync.remote, config.sync.branch),
    running: await lockHeld(await syncFile(wc, 'sync.lock'), deps.lock),
    state,
    conflicts: await listConflicts(wc),
  };
}

/**
 * Die Kopfzeile (backe.md §2.16.2) ohne den Verweis auf `backe sync status`, den die CLI anhängt:
 * `Sync: ` und die offenen Teile mit ` · ` getrennt; nichts offen → `undefined`. Ungepushtes zählt
 * nur mit Remote und nur, wenn die letzte Runde fehlschlug oder der Modus `manual` ist.
 */
export function statusLine(s: SyncStatus): string | undefined {
  const { unpushed, conflicts, failed } = syncLineParts({ ...s, last_error: s.state.last_error });
  const parts: string[] = [];
  if (unpushed !== undefined) parts.push(m.statusUnpushed(unpushed));
  if (conflicts !== undefined) parts.push(m.statusConflicts(conflicts));
  if (failed !== undefined) parts.push(m.statusLastFailed(failed));
  return parts.length === 0 ? undefined : `Sync: ${parts.join(' · ')}`;
}
