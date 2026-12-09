/**
 * Kindprozess für den Test von `AcpRuntime.drain` als echter Prozess: beendet eine Gruppe, die
 * `SIGTERM` übersteht, wartet `drain` ab und meldet danach `drained <pgid>`. Ohne lebende Leitung
 * hielte allein `drain` die Event-Loop am Leben; endete sie vorher, endete der Prozess mit Code 13
 * (offenes Top-Level-`await`) ohne die Meldung.
 *
 * Aufruf: `node acp-drain-child.ts <own|foreign> <dir>`. `own`: ein Fake-Agent dieser Runtime,
 * dessen Kind `SIGTERM` ignoriert. `foreign`: eine fremde Gruppe, die `SIGTERM` ignoriert, als
 * Handle einer früheren Instanz.
 */
import { execFileSync, spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type AcpDeps, AcpRuntime } from '../../src/loop/runtime/acp.ts';
import { fakeAgentCommand } from './acp.ts';

const [mode, dir] = process.argv.slice(2) as [string, string];
// Die Gruppe meldet sich hier erst, wenn sie `SIGTERM` ignoriert; danach ist die FIFO zu, und
// keine Leitung hält den Prozess.
const fifo = join(dir, 'ready');
execFileSync('mkfifo', [fifo]);
const ignoring = readFile(fifo, 'utf8');
const { command } = fakeAgentCommand(
  { turns: [{ child: 'sleep-stubborn', childLifeline: fifo }] },
  dir,
);
let asked: () => void = () => {};
const ready = new Promise<void>((resolve) => {
  asked = resolve;
});
const deps: AcpDeps = {
  harness: () => ({ command }),
  // Hängt nach dem Turn: Die Session endet erst durch `kill`.
  phaseStatus: () => {
    asked();
    return new Promise(() => undefined);
  },
  env: process.env,
  report: () => {},
  ask: async () => undefined,
  logs: join(dir, 'logs'),
  graceMs: 500,
};
const rt = new AcpRuntime(deps);

let handle: string;
if (mode === 'own') {
  handle = await rt.spawn({
    run: 'run-1',
    issue: 'bk-1',
    phase: 'build',
    slot: 'bs-w1',
    harness: 'fake',
    prompt: 'go',
    cwd: dir,
    mode: 'worktree',
    addDirs: [],
    env: {},
    mcpServers: [],
    allow: [],
  });
  await ready;
} else {
  // `sh` und sein `sleep` ignorieren `SIGTERM`; ohne Leitung und ohne Ref hält nichts den Prozess.
  const group = spawn('sh', ['-c', 'trap "" TERM; echo $$ >"$0"; sleep 3600', fifo], {
    detached: true,
    stdio: 'ignore',
  });
  group.unref();
  handle = `acp:${group.pid}:${Date.now()}`;
}
await ignoring;
await rt.kill(handle);
await rt.drain();
process.stdout.write(`drained ${handle.split(':')[1]}\n`);
