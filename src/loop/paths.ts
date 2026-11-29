import { join } from 'node:path';
import type { Homes } from '../context/paths.ts';

/** Pfade der Backstube eines Backlogs unter `<BACKE_HOME>/loop/<backlog>/`. */
export type LoopPaths = {
  dir: string;
  config: string;
  stateDb: string;
  worktrees: string;
  scratch: string;
  /** Protokolle der Sessions, `<logs>/<run>.log` (`backstube.md §2.11.2`). */
  logs: string;
};

/** Berechnet die Pfade; greift nie auf das Dateisystem zu. */
export function loopPaths(homes: Homes, backlog: string): LoopPaths {
  const dir = join(homes.backeHome, 'loop', backlog);
  return {
    dir,
    config: join(dir, 'config.jsonc'),
    stateDb: join(dir, 'state.db'),
    worktrees: join(dir, 'worktrees'),
    scratch: join(dir, 'scratch'),
    logs: join(dir, 'logs'),
  };
}
