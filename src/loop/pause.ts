import type { Homes } from '../context/paths.ts';
import { BackeError } from '../core/errors.ts';
import { readLoopConfig } from './config.ts';
import { openStateDb } from './db/open.ts';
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
 * Die Notbremse (`backstube.md §2.6.5`): schreibt nur `kv.paused`, die Engine liest es im nächsten
 * Tick. Ohne `repo` gilt es für alles: Pausieren setzt `all`, Fortsetzen löscht `all` und alle
 * Repos. Mit `repo` ändert es nur dessen Eintrag; `all` bleibt. Lesen und Schreiben laufen in einer
 * `BEGIN IMMEDIATE`-Transaktion, damit ein paralleler Write nichts verliert. Ohne `config.jsonc`
 * ist die Backstube nicht eingerichtet (`not_found`); eine fehlende `state.db` entsteht dabei,
 * samt `RECONSTRUCT_KEY`, damit die Engine ihre Runs wie nach einem Verlust rekonstruiert
 * (`backstube.md §2.9.4`) und keine Abstürze bucht.
 */
export async function setPaused(
  input: SetPausedInput,
): Promise<{ paused: { all: boolean; repos: string[] } }> {
  const paths = loopPaths(input.homes, input.backlog);
  if ((await readLoopConfig(paths.config)) === undefined) {
    throw new BackeError('not_found', m.noConfig(input.backlog), { hint: m.noConfigHint });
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
