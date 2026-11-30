import {
  buildFeedback,
  filesFromOutput,
  SUMMARY_MAX_BYTES,
  SUMMARY_MAX_LINES,
} from './feedback.ts';

const input = (output: string) => ({
  kind: 'verify_failed' as const,
  round: 2,
  base: '3e1f9a2',
  files: ['src/auth/session.ts'],
  fingerprint: 'sha256:abc',
  history: [{ round: 1, kind: 'conflict' as const, fingerprint: 'sha256:def' }],
  since: ['bk-2m9qx'],
  output,
});

describe('buildFeedback', () => {
  it('kürzt 500 Zeilen auf höchstens 60 Zeilen und 8 KiB, vom Anfang her', () => {
    const output = Array.from({ length: 500 }, (_, i) => `error line ${i}`).join('\n');
    const { summary } = buildFeedback(input(output));
    const lines = summary.split('\n');
    expect(lines.length).toBeLessThanOrEqual(SUMMARY_MAX_LINES);
    expect(Buffer.byteLength(summary)).toBeLessThanOrEqual(SUMMARY_MAX_BYTES);
    expect(lines.slice(0, 3)).toEqual(['error line 0', 'error line 1', 'error line 2']);
  });

  it('kürzt breite Zeilen auf 8 KiB, ohne Mehrbyte-Zeichen zu zerreißen', () => {
    const output = Array.from({ length: 40 }, () => 'ä'.repeat(300)).join('\n');
    const { summary } = buildFeedback(input(output));
    expect(Buffer.byteLength(summary)).toBeLessThanOrEqual(SUMMARY_MAX_BYTES);
    expect(summary).not.toContain('�');
    expect(summary.startsWith('ä'.repeat(300))).toBe(true);
  });

  it('kürzt eine einzelne überlange Zeile', () => {
    const { summary } = buildFeedback(input('x'.repeat(100_000)));
    expect(Buffer.byteLength(summary)).toBeLessThanOrEqual(SUMMARY_MAX_BYTES);
    expect(summary.startsWith('xxx')).toBe(true);
  });

  it('entfernt ANSI-Sequenzen aus summary', () => {
    const { summary } = buildFeedback(
      input('\u001b[31mFAIL\u001b[39m src/a.ts\n\u001b[2m  5|\u001b[22m x'),
    );
    expect(summary).toBe('FAIL src/a.ts\n  5| x');
  });

  it('kurze Ausgabe bleibt unverändert; Feldnamen wie in backstube.md §2.7.1', () => {
    const fb = buildFeedback({ ...input('boom'), log: 'verify-1.log' });
    expect(fb).toEqual({
      kind: 'verify_failed',
      round: 2,
      base: '3e1f9a2',
      files: ['src/auth/session.ts'],
      summary: 'boom',
      fingerprint: 'sha256:abc',
      history: [{ round: 1, kind: 'conflict', fingerprint: 'sha256:def' }],
      since: ['bk-2m9qx'],
      log: 'verify-1.log',
    });
    expect(fb).not.toHaveProperty('output');
  });
});

describe('filesFromOutput', () => {
  const ROOT = '/work/repo';
  it.each([
    ['relativ mit Zeile und Spalte', 'src/a.ts:12:5 boom', ['src/a.ts']],
    ['absolut unter repoRoot', `${ROOT}/src/b.ts:3 boom`, ['src/b.ts']],
    ['Klammer-Notation', 'src/c.ts(4,2): error TS1', ['src/c.ts']],
    ['./-Präfix', './src/d.ts:1:1', ['src/d.ts']],
    ['ANSI', '\u001b[31msrc/e.ts:1\u001b[39m', ['src/e.ts']],
    [
      'außerhalb des Repos, URL, node:-Pfad',
      '/usr/lib/x.js:3 http://h/y.js:4 node:internal/z.js:5 ../up.ts:1',
      [],
    ],
    ['Dauer ist keine Datei', 'done in 1.3s', []],
  ])('%s', (_name, output, expected) => {
    expect(filesFromOutput(output, ROOT)).toEqual(expected);
  });

  it('sortiert und entdoppelt', () => {
    expect(filesFromOutput('b.ts:1\na.ts:2\nb.ts:9', ROOT)).toEqual(['a.ts', 'b.ts']);
  });

  it('leerer Root', () => {
    expect(filesFromOutput('a.ts:1', '')).toEqual(['a.ts']);
  });
});
