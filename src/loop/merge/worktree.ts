/**
 * Merge-Worktree eines Repos nach `backstube.md §2.6.2`: ein wegwerfbarer, losgelöster Checkout
 * unter `<worktrees>/<repo>/_merge`, in dem Rebase und Verify der Queue laufen. `keep` rettet Caches
 * über den Reset hinweg; `prepare` (Install o. Ä.) läuft nur, wenn sich seine Eingaben ändern.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Homes } from '../../context/paths.ts';
import { BackeError } from '../../core/errors.ts';
import { git } from '../../git/exec.ts';
import { headState } from '../../git/repo.ts';
import type { LoopConfig } from '../config.ts';
import { kvGet, kvSet } from '../db/tables.ts';
import { isMissing } from '../fs-errors.ts';
import type { LoopPaths } from '../paths.ts';
import { MERGE_DIR, worktreePath } from '../workdirs.ts';
import { removeWorktree } from '../worktree.ts';
import { m } from './worktree.messages.ts';

export { MERGE_DIR };

/** Pfad des Merge-Worktrees von `repo`: `<worktree-wurzel>/<repo>/_merge`. */
export function mergeWorktreePath(
  cfg: LoopConfig,
  paths: LoopPaths,
  homes: Homes,
  repo: string,
): string {
  return worktreePath({ cfg, paths, homes }, repo, MERGE_DIR);
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

/** Steht `path` als gesperrter Worktree bei `clone` (`git worktree list --porcelain`)? */
async function isLockedWorktree(clone: string, path: string): Promise<boolean> {
  const { stdout } = await git(['worktree', 'list', '--porcelain'], { cwd: clone });
  let current: string | undefined;
  for (const line of stdout.split('\n')) {
    if (line.startsWith('worktree ')) current = line.slice('worktree '.length);
    else if (line === 'locked' || line.startsWith('locked ')) {
      if (current === path) return true;
    }
  }
  return false;
}

/**
 * Setzt den Merge-Worktree auf `baseSha` zurück und räumt Unversioniertes ab, ausgenommen `keep`
 * (je Eintrag genau ein `-e <eintrag>`, unverändert). Fehlt der Worktree, ist er gesperrt, steht
 * darin noch eine abgebrochene Operation (Rebase, Merge, Revert, Cherry-Pick) oder scheitert der
 * Reset, wird er entfernt und neu angelegt (`git worktree add --detach`); scheitert auch das, wirft
 * die Funktion `unexpected`.
 *
 * `recreated` ist `true`, wenn der Worktree neu angelegt wurde: Alles darin, auch die `keep`-Caches,
 * ist dann weg. Der Aufrufer löscht in dem Fall `prepare_hash:<repo>`, damit `prepareIfChanged`
 * wieder läuft.
 */
export async function resetMergeWorktree(i: {
  clone: string;
  path: string;
  baseSha: string;
  keep: readonly string[];
}): Promise<{ recreated: boolean }> {
  const path = resolve(i.path);
  if ((await exists(path)) && !(await isLockedWorktree(i.clone, path))) {
    try {
      // Den Rest eines abgebrochenen Rebase, Merge, Revert oder Cherry-Pick (`rebase-merge/` u. a.)
      // lässt `reset --hard` stehen, und jeder spätere Schritt scheiterte daran: neu anlegen.
      if ((await headState(path)).operation !== undefined) throw new Error('operation in progress');
      await git(['reset', '--hard', i.baseSha], { cwd: path });
      await git(['clean', '-ffdx', ...i.keep.flatMap((e) => ['-e', e])], { cwd: path });
      return { recreated: false };
    } catch {
      // Wegwerfbar: ein kaputter Worktree wird ersetzt, nicht repariert.
    }
  }
  try {
    await removeWorktree({ clone: i.clone, path }).catch(async () => {
      // Ein beschädigtes Verzeichnis (etwa ein kaputtes `.git`) lässt sich nicht regulär entfernen.
      await rm(path, { recursive: true, force: true });
      await removeWorktree({ clone: i.clone, path });
    });
    await mkdir(dirname(path), { recursive: true });
    await git(['worktree', 'add', '--detach', path, i.baseSha], { cwd: i.clone });
  } catch (error) {
    throw new BackeError(
      'unexpected',
      m.createFailed(path, error instanceof Error ? error.message : String(error)),
    );
  }
  return { recreated: true };
}

const MISSING = '\0missing';

/**
 * Hash über die Kommandos aus `prepare.run` und über Name und Inhalt der `when_changed`-Einträge,
 * beides in Reihenfolge: Ein geändertes Kommando läuft auch bei gleichen Eingaben. Eine fehlende
 * Datei zählt als eigener Marker.
 */
async function inputHash(
  path: string,
  prepare: { run: readonly string[]; when_changed: readonly string[] },
): Promise<string> {
  const h = createHash('sha256');
  h.update(`${JSON.stringify(prepare.run)}\0`);
  for (const entry of prepare.when_changed) {
    h.update(`${entry}\0`);
    try {
      h.update(await readFile(join(path, entry)));
    } catch (error) {
      if (!isMissing(error)) throw error;
      h.update(MISSING);
    }
    h.update('\0');
  }
  return h.digest('hex');
}

/**
 * Führt `prepare.run` nacheinander über `run` (Exit-Code) aus, wenn es noch keinen Hash unter
 * `prepare_hash:<repo>` gibt oder der Hash über die Kommandos und die `when_changed`-Dateien
 * abweicht. Das erste Kommando mit Exit-Code ungleich 0 ergibt `failed` und lässt den alten Hash
 * stehen, damit der nächste Job es erneut versucht. Ohne `prepare` gilt `skipped`.
 */
export async function prepareIfChanged(i: {
  db: DatabaseSync;
  repo: string;
  path: string;
  prepare: { run: string[]; when_changed: string[] } | undefined;
  /** Führt ein Kommando aus (mit der Env des Merge-Jobs) und liefert seinen Exit-Code. */
  run: (cmd: string) => Promise<number>;
}): Promise<'skipped' | 'ran' | 'failed'> {
  if (i.prepare === undefined) return 'skipped';
  const key = `prepare_hash:${i.repo}`;
  const hash = await inputHash(i.path, i.prepare);
  if (kvGet(i.db, key) === hash) return 'skipped';
  for (const cmd of i.prepare.run) {
    if ((await i.run(cmd)) !== 0) return 'failed';
  }
  kvSet(i.db, key, hash);
  return 'ran';
}
