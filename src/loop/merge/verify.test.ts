import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mergeEnv, runVerify } from './verify.ts';

const execFileAsync = promisify(execFile);
const ENV = { PATH: process.env.PATH ?? '' };

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'verify-'));
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(dir, { recursive: true, force: true });
});

const base = (commands: string[], signal = new AbortController().signal) => ({
  cwd: dir,
  commands,
  env: ENV,
  timeoutMs: 600_000,
  signal,
  graceMs: 30_000,
});

/** Lebt der Prozess noch? Ein Zombie zählt als tot (Linux: `/proc/<pid>/stat`). */
async function alive(pid: number): Promise<boolean> {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
    return !/^\d+ \(.*\) Z /.test(stat);
  } catch {
    return false;
  }
}

/**
 * Startet `body` als Kommando, das seine Hintergrund-PID in `pid` schreibt und über eine FIFO
 * meldet, dass es steht; so braucht der Test weder Polling noch Fristen.
 */
async function startedGroup<T>(body: string, run: (cmd: string) => Promise<T>) {
  const fifo = join(dir, 'ready');
  await execFileAsync('mkfifo', [fifo]);
  const result = run(`${body} echo $! > pid; echo > ready; wait`);
  await readFile(fifo);
  return {
    result,
    pid: async () => Number((await readFile(join(dir, 'pid'), 'utf8')).trim()),
  };
}

describe('runVerify', () => {
  it('meldet ok, wenn alle Kommandos grün sind, mit Kopfzeile je Kommando', async () => {
    const r = await runVerify(base(['echo eins', 'echo zwei']));
    expect(r).toEqual({ ok: true, log: '$ echo eins\neins\n$ echo zwei\nzwei\n' });
  });

  it('stoppt am ersten roten Kommando und startet die übrigen nicht', async () => {
    const r = await runVerify(base(['true', 'echo boom >&2; exit 3', 'touch never']));
    expect(r).toEqual({
      ok: false,
      reason: 'failed',
      failed: [{ index: 1, output: 'boom\n' }],
      log: '$ true\n$ echo boom >&2; exit 3\nboom\n',
    });
    expect(existsSync(join(dir, 'never'))).toBe(false);
  });

  it('führt stdout und stderr in einer Ausgabe zusammen, log und output stimmen überein', async () => {
    const r = await runVerify(base(['echo a; echo b >&2; exit 1']));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect([...(r.failed[0]?.output ?? '')].sort().join('')).toBe('\n\nab');
    expect(r.log).toBe(`$ echo a; echo b >&2; exit 1\n${r.failed[0]?.output}`);
  });

  it('läuft im angegebenen Verzeichnis und mit der übergebenen Env', async () => {
    const r = await runVerify({
      ...base(['pwd; echo $BACKE_LOOP_ISSUE']),
      env: { ...ENV, BACKE_LOOP_ISSUE: 'x-1' },
    });
    expect(r.log).toContain(`${await import('node:fs').then((f) => f.realpathSync(dir))}\nx-1\n`);
  });

  it('meldet ein nicht startbares Verzeichnis als rot', async () => {
    const r = await runVerify({ ...base(['true']), cwd: join(dir, 'fehlt') });
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.reason).toBe('failed');
  });

  it('beendet beim Timeout die ganze Prozessgruppe und hängt die Zeile an', async () => {
    const { result, pid } = await startedGroup('sleep 3600 &', (cmd) =>
      runVerify({ ...base(['true', cmd]), timeoutMs: 1_800_000 }),
    );
    vi.advanceTimersByTime(1_800_000);
    const r = await result;
    expect(r).toMatchObject({ ok: false, reason: 'timeout' });
    if (r.ok) return;
    expect(r.failed).toHaveLength(1);
    expect(r.failed[0]?.index).toBe(1);
    expect(r.failed[0]?.output.endsWith('verify timed out after 30 min\n')).toBe(true);
    expect(r.log.endsWith('verify timed out after 30 min\n')).toBe(true);
    expect(await alive(await pid())).toBe(false);
  });

  it('schickt nach der Frist SIGKILL, wenn SIGTERM ignoriert wird', async () => {
    const { result, pid } = await startedGroup("trap '' TERM; sleep 3600 &", (cmd) =>
      runVerify({ ...base([cmd]), timeoutMs: 60_000, graceMs: 5_000 }),
    );
    vi.advanceTimersByTime(60_000);
    expect(await alive(await pid())).toBe(true);
    vi.advanceTimersByTime(5_000);
    expect(await result).toMatchObject({ ok: false, reason: 'timeout' });
    expect(await alive(await pid())).toBe(false);
  });

  it('beendet bei abort die Gruppe und meldet aborted ohne Fehlerausgabe', async () => {
    const ac = new AbortController();
    const { result, pid } = await startedGroup('sleep 3600 &', (cmd) =>
      runVerify(base([cmd], ac.signal)),
    );
    ac.abort();
    const r = await result;
    expect(r).toMatchObject({ ok: false, reason: 'aborted', failed: [] });
    expect(await alive(await pid())).toBe(false);
  });

  it('startet nichts, wenn das Signal schon abgebrochen ist', async () => {
    const r = await runVerify(base(['touch never'], AbortSignal.abort()));
    expect(r).toEqual({ ok: false, reason: 'aborted', failed: [], log: '' });
    expect(existsSync(join(dir, 'never'))).toBe(false);
  });

  it('rendert ein Timeout mit Nachkommastellen ohne unnötige Nullen', async () => {
    const { result } = await startedGroup('sleep 3600 &', (cmd) =>
      runVerify({ ...base([cmd]), timeoutMs: 90_000 }),
    );
    vi.advanceTimersByTime(90_000);
    const r = await result;
    expect(r.ok === false && r.log).toContain('verify timed out after 1.5 min\n');
  });
});

describe('mergeEnv', () => {
  it('streicht geerbte BACKE_*-Variablen und setzt die Variablen des Jobs', () => {
    const env = mergeEnv({
      issue: 'bck-1',
      portBase: 41300,
      base: { PATH: '/bin', BACKE_USER: 'x', BACKE_FOO: 'y', BACKE_LOOP_SLOT: 'bs-w1' },
    });
    expect(env).toEqual({
      PATH: '/bin',
      BACKE_LOOP: '1',
      BACKE_LOOP_ISSUE: 'bck-1',
      BACKE_LOOP_PHASE: 'merge',
      BACKE_LOOP_PORT_BASE: '41300',
    });
  });
});
