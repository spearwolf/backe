/**
 * Verify im Merge-Worktree (`backstube.md §2.6.3` Schritt 3, §2.12): die Kommandos nacheinander per
 * `sh -c` in einer eigenen Prozessgruppe, ein hartes Timeout für den ganzen Lauf, das erste rote
 * Kommando beendet ihn.
 */
import { spawn } from 'node:child_process';
import type { Env } from '../../core/env.ts';
import { agentEnv, GRACE_MS, signal } from '../runtime/acp.ts';

export type VerifyResult =
  | { ok: true; log: string }
  | {
      ok: false;
      reason: 'failed' | 'timeout' | 'aborted';
      failed: { index: number; output: string }[];
      log: string;
    };

/** Zeitgeber für Timeout und Nachfrist; Tests geben eigene. */
export type Timers = { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout };

/**
 * Env eines Merge-Jobs (`backstube.md §2.12`): die Basis ohne jede geerbte `BACKE_*`-Variable
 * (`agentEnv`), dazu die Variablen des Jobs. `backeHome` ist das absolute `BACKE_HOME`, falls die
 * Engine eines gesetzt bekam, wie bei `sessionEnv`. Kein `BACKE_LOOP_SLOT` und kein `BACKE_USER`:
 * Der Merge-Worktree gehört keinem Slot.
 */
export function mergeEnv(i: {
  issue: string;
  portBase: number;
  base: Env;
  backeHome?: string;
}): Env {
  return agentEnv(i.base, {
    ...(i.backeHome === undefined ? {} : { BACKE_HOME: i.backeHome }),
    BACKE_LOOP: '1',
    BACKE_LOOP_ISSUE: i.issue,
    BACKE_LOOP_PHASE: 'merge',
    BACKE_LOOP_PORT_BASE: String(i.portBase),
  });
}

/**
 * `verify timed out after <n> min`. Bei einem Timeout ist diese Zeile die ganze `output` des
 * Kommandos, und nur sie geht mit dem Index in den Fingerprint ein (`backstube.md §2.7.2`): Die
 * Ausgabe bis zum Abbruch hängt davon ab, wie weit das Kommando kam, und steht nur im Log.
 */
const timeoutLine = (timeoutMs: number): string =>
  `verify timed out after ${Number((timeoutMs / 60_000).toFixed(2))} min`;

/** Hängt `line` als eigene Zeile an, auch wenn die Ausgabe nicht auf einem Zeilenumbruch endet. */
const withLine = (output: string, line: string): string =>
  `${output}${output === '' || output.endsWith('\n') ? '' : '\n'}${line}\n`;

type Ran = { code: number | null; output: string };

export async function runVerify(i: {
  cwd: string;
  commands: readonly string[];
  env: Env;
  timeoutMs: number;
  signal: AbortSignal;
  graceMs?: number;
  timers?: Timers;
}): Promise<VerifyResult> {
  const timers = i.timers ?? { setTimeout, clearTimeout };
  const graceMs = i.graceMs ?? GRACE_MS;
  let log = '';
  let stop: 'timeout' | 'aborted' | undefined;
  let killCurrent: (() => void) | undefined;

  // Ende per Signal an die Gruppe; ohne laufendes Kommando merkt sich `stop` den Grund.
  const halt = (reason: 'timeout' | 'aborted'): void => {
    stop ??= reason;
    killCurrent?.();
  };
  const timeout = timers.setTimeout(() => halt('timeout'), i.timeoutMs);
  const onAbort = (): void => halt('aborted');
  i.signal.addEventListener('abort', onAbort, { once: true });
  if (i.signal.aborted) onAbort();

  const run = (command: string): Promise<Ran> =>
    new Promise((resolve) => {
      let output = '';
      const child = spawn('sh', ['-c', command], {
        cwd: i.cwd,
        env: i.env as NodeJS.ProcessEnv,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const pgid = child.pid;
      let grace: ReturnType<typeof setTimeout> | undefined;
      const done = (code: number | null): void => {
        if (grace !== undefined) timers.clearTimeout(grace);
        // Was das Kommando im Hintergrund zurückließ (Dev-Server, Watcher), endet mit ihm; ohne
        // übrige Mitglieder der Gruppe ist das ein `ESRCH`, den `signal` schluckt.
        if (pgid !== undefined) signal(pgid, 'SIGKILL');
        killCurrent = undefined;
        resolve({ code, output });
      };
      const take = (chunk: string): void => {
        output += chunk;
        log += chunk;
      };
      for (const stream of [child.stdout, child.stderr]) {
        stream.setEncoding('utf8');
        stream.on('data', take);
      }
      child.once('error', (error) => {
        take(`${error.message}\n`);
        done(null);
      });
      child.once('close', done);
      killCurrent = () => {
        if (pgid === undefined || grace !== undefined) return;
        signal(pgid, 'SIGTERM');
        grace = timers.setTimeout(() => signal(pgid, 'SIGKILL'), graceMs);
      };
      if (stop !== undefined) killCurrent();
    });

  try {
    for (const [index, command] of i.commands.entries()) {
      if (stop !== undefined) break;
      log += `$ ${command}\n`;
      const ran = await run(command);
      if (stop === 'timeout') {
        const line = timeoutLine(i.timeoutMs);
        log = withLine(log, line);
        return { ok: false, reason: 'timeout', failed: [{ index, output: `${line}\n` }], log };
      }
      if (stop === 'aborted') return { ok: false, reason: 'aborted', failed: [], log };
      if (ran.code !== 0) {
        return { ok: false, reason: 'failed', failed: [{ index, output: ran.output }], log };
      }
    }
    if (stop === 'aborted') return { ok: false, reason: 'aborted', failed: [], log };
    if (stop === 'timeout') {
      log = withLine(log, timeoutLine(i.timeoutMs));
      return { ok: false, reason: 'timeout', failed: [], log };
    }
    return { ok: true, log };
  } finally {
    timers.clearTimeout(timeout);
    i.signal.removeEventListener('abort', onAbort);
  }
}
