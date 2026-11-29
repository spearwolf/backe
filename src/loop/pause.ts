import type { Homes } from '../context/paths.ts';
import { BackeError } from '../core/errors.ts';
import { assertRepoName } from '../core/names.ts';
import { readLoopConfig } from './config.ts';
import { hasKvTable, openStateDb, openStateDbReadOnly } from './db/open.ts';
import { kvSet, RECONSTRUCT_KEY } from './db/tables.ts';
import { loopPaths } from './paths.ts';
import { m } from './pause.messages.ts';
import { readPaused } from './snapshot.ts';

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
 * Repos. Mit `repo` ändert es nur dessen Eintrag; `all` bleibt. `repo` muss ein gültiger Repo-Name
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
