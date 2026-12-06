/**
 * Die feste Sperrliste als PreToolUse-Hook (`backstube.md §2.11.2`, §3.32): Ein Harness im Modus
 * `auto` stellt keine Permission-Anfragen, also prüft `backe loop guard` jedes Shell-Kommando der
 * Session, bevor es läuft. Ein Treffer steht im Journal wie eine abgelehnte Anfrage.
 */

import type { Homes } from '../context/paths.ts';
import { BackeError } from '../core/errors.ts';
import { openStateDbPlain } from './db/open.ts';
import { getRun, kvGet } from './db/tables.ts';
import { m } from './guard.messages.ts';
import { journalEvent } from './journal.ts';
import { loopPaths } from './paths.ts';
import { blocked } from './runtime/allow.ts';
import type { SessionMode } from './runtime/types.ts';

const MODES: readonly string[] = ['worktree', 'repo', 'scratch'] satisfies SessionMode[];

export type GuardInput = {
  homes: Homes;
  backlog: string;
  mode: SessionMode;
  /** Run der Session; ohne ihn steht der Treffer ohne Issue im Journal. */
  run?: string;
  /** Eingabe des Hooks (JSON auf stdin): `tool_input.command` ist das Shell-Kommando. */
  hook: string;
};

/**
 * Was der Agent als Fehler seines Tool-Calls liest: fest englisch und unabhängig von der
 * Host-Locale, wie Start- und Folge-Prompt (`backstube.md §3.27`).
 */
export const guardBlockedText = (part: string): string =>
  `Blocked by the Backstube: ${part}. The target branch and the shared clone change only through the merge queue; take another way.`;

/**
 * Prüft das Kommando des Hooks gegen die feste Sperrliste für `mode`; `blocked` nennt das
 * gesperrte Teilkommando. Ein Aufruf ohne Shell-Kommando geht durch. Was sich nicht als JSON lesen
 * lässt, scheitert mit `validation`, ebenso ein unbekannter Modus: Der Hook sperrt dann, statt
 * ungeprüft durchzulassen.
 */
export async function guard(input: GuardInput): Promise<{ blocked?: string }> {
  if (!MODES.includes(input.mode)) throw new BackeError('validation', m.mode(input.mode));
  let command: unknown;
  try {
    const parsed = JSON.parse(input.hook) as { tool_input?: { command?: unknown } } | null;
    command = parsed?.tool_input?.command;
  } catch {
    throw new BackeError('validation', m.unreadable);
  }
  if (typeof command !== 'string') return {};
  const part = blocked(command, input.mode);
  if (part === undefined) return {};
  record(input, command);
  return { blocked: part };
}

/**
 * Der Treffer als `runtime`-Ereignis `permission` mit `skipped`. Ein verlorener Eintrag wiegt
 * weniger als ein Kommando, das wegen des Journals durchginge: Fehler bleiben hier, und eine
 * fehlende `state.db` legt der Hook nicht an.
 */
function record(input: GuardInput, command: string): void {
  try {
    const db = openStateDbPlain(loopPaths(input.homes, input.backlog).stateDb);
    if (db === undefined) return;
    try {
      const run = input.run === undefined ? undefined : getRun(db, input.run);
      const payload = { view: { kind: 'execute', paths: [], command }, reason: 'denylist' };
      journalEvent(
        db,
        {
          tick: Number(kvGet(db, 'tick') ?? 0),
          action: 'permission',
          rule: 'runtime',
          ...(run === undefined
            ? { payload: { run: input.run, payload } }
            : { run_id: run.id, issue_id: run.issue_id, payload }),
        },
        'skipped',
      );
    } finally {
      db.close();
    }
  } catch {
    // Das Journal hält den Hook nie auf.
  }
}
