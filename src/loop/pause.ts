import type { DatabaseSync } from 'node:sqlite';
import type { Homes } from '../context/paths.ts';
import { BackeError } from '../core/errors.ts';
import { assertRepoName } from '../core/names.ts';
import { readLoopConfig } from './config.ts';
import { hasKvTable, openStateDb, openStateDbReadOnly } from './db/open.ts';
import { kvDelete, kvDeletePrefix, kvGet, kvSet, RECONSTRUCT_KEY } from './db/tables.ts';
import { HARNESS_DRY_PREFIX, HARNESS_PAUSE_KEY } from './harness-brake.ts';
import { loopPaths } from './paths.ts';
import { m } from './pause.messages.ts';
import type { PausedReason } from './read-model-types.ts';
import { readPaused } from './snapshot.ts';

export type { PausedReason };

/** `kv`-Schlüssel des Grunds, aus dem die Backstube `repo` angehalten hat. */
export const pausedReasonKey = (repo: string): string => `paused_reason:${repo}`;

const PAUSED_REASON_PREFIX = 'paused_reason:';

/** Der Grund, aus dem die Backstube `repo` angehalten hat; fehlt er oder ist er kaputt, `undefined`. */
export function readPausedReason(db: DatabaseSync, repo: string): PausedReason | undefined {
  const raw = kvGet(db, pausedReasonKey(repo));
  if (raw === undefined) return undefined;
  try {
    const v = JSON.parse(raw) as Partial<PausedReason>;
    return v.kind === 'verify_base' &&
      typeof v.target === 'string' &&
      typeof v.sha === 'string' &&
      typeof v.log === 'string'
      ? { kind: v.kind, target: v.target, sha: v.sha, log: v.log }
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Die Notbremse für `repo`, von der Backstube selbst gezogen, samt Grund. Wie `setPaused` in einer
 * `BEGIN IMMEDIATE`-Transaktion; `backe loop resume` hebt sie auf und löscht den Grund.
 */
export function pauseRepoFor(db: DatabaseSync, repo: string, reason: PausedReason): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    const cur = readPaused(db);
    const repos = [...new Set([...cur.repos, repo])].sort();
    kvSet(db, 'paused', JSON.stringify({ all: cur.all, repos }));
    kvSet(db, pausedReasonKey(repo), JSON.stringify(reason));
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export type SetPausedInput = {
  homes: Homes;
  backlog: string;
  pause: boolean;
  repo?: string;
};

/**
 * Stand der Notbremse laut `state.db`, nur lesend. Ohne Datei ist nichts pausiert, ebenso in einer
 * leeren Datenbank ohne `kv`-Tabelle, die `openStateDb` erst aufbaut.
 */
export function readPausedFile(stateDb: string): { all: boolean; repos: string[] } {
  const db = openStateDbReadOnly(stateDb);
  if (db === undefined) return { all: false, repos: [] };
  try {
    if (!hasKvTable(db)) return { all: false, repos: [] };
    return readPaused(db);
  } finally {
    db.close();
  }
}

const pausedRepos = (stateDb: string): string[] => readPausedFile(stateDb).repos;

/**
 * Die Notbremse (`backstube.md §2.6.5`): schreibt nur `kv.paused`, die Engine liest es im nächsten
 * Tick. Ohne `repo` gilt es für alles: Pausieren setzt `all`, Fortsetzen löscht `all` und alle
 * Repos. Mit `repo` ändert es nur dessen Eintrag; `all` bleibt. Fortsetzen löscht den Grund, aus
 * dem die Backstube ein Repo selbst angehalten hat (`pauseRepoFor`). `repo` muss ein gültiger Repo-Name
 * sein (`validation`); nennt die Config Repos, muss es eines davon sein, außer beim Fortsetzen eines
 * schon pausierten (es könnte aus der Config verschwunden sein). Lesen und Schreiben laufen in einer
 * `BEGIN IMMEDIATE`-Transaktion, damit ein paralleler Write nichts verliert. Ohne `config.jsonc`
 * ist die Backstube nicht eingerichtet (`not_found`); eine fehlende `state.db` entsteht dabei,
 * samt `RECONSTRUCT_KEY`, damit die Engine ihre Runs wie nach einem Verlust rekonstruiert
 * (`backstube.md §2.9.4`) und keine Abstürze bucht.
 */
export async function setPaused(
  input: SetPausedInput,
): Promise<{ paused: { all: boolean; repos: string[] } }> {
  if (input.repo !== undefined) assertRepoName(input.repo);
  const paths = loopPaths(input.homes, input.backlog);
  const cfg = await readLoopConfig(paths.config);
  if (cfg === undefined) {
    throw new BackeError('not_found', m.noConfig(input.backlog), { hint: m.noConfigHint });
  }
  const known = Object.keys(cfg.repos).sort();
  const repo = input.repo;
  // Vor dem Öffnen: Eine Ablehnung legt keine `state.db` an.
  if (
    repo !== undefined &&
    known.length > 0 &&
    !known.includes(repo) &&
    (input.pause || !pausedRepos(paths.stateDb).includes(repo))
  ) {
    throw new BackeError('validation', m.unknownRepo(repo), {
      hint: m.knownRepos(known.join(', ')),
    });
  }
  const { db, fresh } = openStateDb(paths.stateDb);
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      const cur = readPaused(db);
      let next: { all: boolean; repos: string[] };
      if (input.repo === undefined) {
        next = { all: input.pause, repos: input.pause ? cur.repos : [] };
      } else {
        const repos = new Set(cur.repos);
        if (input.pause) repos.add(input.repo);
        else repos.delete(input.repo);
        next = { all: cur.all, repos: [...repos].sort() };
      }
      kvSet(db, 'paused', JSON.stringify(next));
      // Wer fortsetzt, hat den Grund behoben; ein Grund ohne Pause stünde sonst für immer da.
      if (!input.pause) {
        if (input.repo === undefined) {
          kvDeletePrefix(db, PAUSED_REASON_PREFIX);
          // Die Bremse bei Harness-Fehlern zählt nach dem Fortsetzen von vorn (`backstube.md §2.6.5`).
          kvDelete(db, HARNESS_PAUSE_KEY);
          kvDeletePrefix(db, HARNESS_DRY_PREFIX);
        } else kvDelete(db, pausedReasonKey(input.repo));
      }
      if (fresh) kvSet(db, RECONSTRUCT_KEY, '1');
      db.exec('COMMIT');
      return { paused: next };
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } finally {
    db.close();
  }
}
