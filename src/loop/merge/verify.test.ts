import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lifeline } from '../../../test/helpers/process.ts';
import { mergeEnv, runVerify } from './verify.ts';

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

/**
 * Startet `body` als Kommando, dessen Hintergrundprozess `sleep` über eine Lifeline meldet, dass er
 * steht (PID-Zeile) und dass er beendet ist (`gone`); so braucht der Test weder Polling noch Fristen
 * und kein `/proc`.
 */
async function startedGroup<T>(body: string, run: (cmd: string) => Promise<T>) {
  const line = lifeline(dir);
  const result = run(`${body} sh -c 'echo $$; exec sleep 3600' > ${line.path} & wait`);
  const pid = await line.pid;
  return { result, pid, gone: line.gone };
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
    const { result, gone } = await startedGroup('', (cmd) =>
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
    await gone;
  });

  it('schickt nach der Frist SIGKILL, wenn SIGTERM ignoriert wird', async () => {
    const { result, pid, gone } = await startedGroup("trap '' TERM;", (cmd) =>
      runVerify({ ...base([cmd]), timeoutMs: 60_000, graceMs: 5_000 }),
    );
    vi.advanceTimersByTime(60_000);
    expect(() => process.kill(pid, 0)).not.toThrow();
    vi.advanceTimersByTime(5_000);
    expect(await result).toMatchObject({ ok: false, reason: 'timeout' });
    await gone;
  });

  it('beendet bei abort die Gruppe und meldet aborted ohne Fehlerausgabe', async () => {
    const ac = new AbortController();
    const { result, gone } = await startedGroup('', (cmd) => runVerify(base([cmd], ac.signal)));
    ac.abort();
    const r = await result;
    expect(r).toMatchObject({ ok: false, reason: 'aborted', failed: [] });
    await gone;
  });

  it('startet nichts, wenn das Signal schon abgebrochen ist', async () => {
    const r = await runVerify(base(['touch never'], AbortSignal.abort()));
    expect(r).toEqual({ ok: false, reason: 'aborted', failed: [], log: '' });
    expect(existsSync(join(dir, 'never'))).toBe(false);
  });

  it('rendert ein Timeout mit Nachkommastellen ohne unnötige Nullen', async () => {
    const { result } = await startedGroup('', (cmd) =>
      runVerify({ ...base([cmd]), timeoutMs: 90_000 }),
    );
    vi.advanceTimersByTime(90_000);
    const r = await result;
    expect(r.ok === false && r.log).toContain('verify timed out after 1.5 min\n');
  });
});

describe('mergeEnv', () => {
  it('setzt ein übergebenes BACKE_HOME und streicht ein geerbtes, wenn keines übergeben wird', () => {
    const input = { issue: 'bck-1', portBase: 1, base: { BACKE_HOME: 'rel/home' } };
    expect(mergeEnv({ ...input, backeHome: '/abs/home' }).BACKE_HOME).toBe('/abs/home');
    expect('BACKE_HOME' in mergeEnv(input)).toBe(false);
  });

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
