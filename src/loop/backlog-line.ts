import { BackeError } from '../core/errors.ts';
import { subcommand } from '../git/exec.ts';
import {
  gitCwdMissingText,
  gitFailedText,
  gitKilledText,
  gitNotStartedText,
  gitTimedOutText,
} from './backlog-texts.ts';

/**
 * Ein unerwarteter Fehler (`unexpected`), der außer seiner Meldung im Katalog (folgt dem Locale)
 * eine feste englische Zeile fürs Backlog trägt, denn Texte im Backlog sind locale-unabhängig.
 * `backlogLineOf` nimmt diese Zeile für den Kommentar am Issue.
 */
export class BacklogLineError extends BackeError {
  readonly backlogLine: string;
  constructor(message: string, backlogLine: string, details?: unknown) {
    super('unexpected', message, details === undefined ? undefined : { details });
    this.backlogLine = backlogLine;
  }
}

const firstLine = (text: string): string => text.split('\n').find((l) => l.trim() !== '') ?? text;

/** Details eines gescheiterten Git-Aufrufs aus `src/git/exec.ts`. */
type ExecDetails = {
  args: readonly string[];
  exitCode?: number;
  stderr?: string;
  timeoutMs?: number;
  signal?: string | null;
  cwd?: string;
  cause?: string;
};

function execDetails(error: unknown): ExecDetails | undefined {
  if (!(error instanceof BackeError) || typeof error.details !== 'object') return undefined;
  const d = error.details as Partial<ExecDetails> | null;
  return d !== null && Array.isArray(d.args) ? (d as ExecDetails) : undefined;
}

/**
 * Erste Zeile eines Fehlers fürs Backlog, unabhängig vom Locale: die feste Zeile eines
 * `BacklogLineError`; bei einem gescheiterten Git-Aufruf eine englische Zeile aus seinen Details
 * (Exit-Code und erste Zeile von stderr, Frist, Signal, fehlendes Arbeitsverzeichnis oder
 * Startfehler); sonst die erste Zeile der Meldung.
 */
export function backlogLineOf(error: unknown): string {
  if (error instanceof BacklogLineError) return error.backlogLine;
  const exec = execDetails(error);
  if (exec !== undefined) {
    const command = subcommand(exec.args);
    if (exec.timeoutMs !== undefined) return gitTimedOutText(command, exec.timeoutMs);
    if (typeof exec.signal === 'string') return gitKilledText(command, exec.signal);
    if (exec.exitCode !== undefined) {
      return gitFailedText(command, exec.exitCode, firstLine(exec.stderr ?? ''));
    }
    if (exec.cwd !== undefined) return gitCwdMissingText(command, exec.cwd);
    if (exec.cause !== undefined) return gitNotStartedText(command, exec.cause);
  }
  return firstLine(error instanceof Error ? error.message : String(error));
}
