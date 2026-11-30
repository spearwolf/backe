import {
  classify,
  conflictFingerprint,
  normalizeErrorLines,
  verifyFingerprint,
} from './fingerprint.ts';

const ROOT = '/work/repo';
const fp = (output: string, index = 0) => verifyFingerprint([{ index, output }], ROOT);

describe('verifyFingerprint: gleiche Fehlermeldung, andere Flüchtiges', () => {
  const base = 'FAIL src/a.ts > login rejects\nAssertionError: expected 1 to be 2';
  it.each([
    [
      'Zeitstempel',
      '2026-11-30T10:00:00Z FAIL src/a.ts > login rejects\nAssertionError: expected 1 to be 2',
      '10:00:01 FAIL src/a.ts > login rejects\nAssertionError: expected 1 to be 2',
    ],
    [
      'Dauer',
      'FAIL src/a.ts > login rejects 12ms\nAssertionError: expected 1 to be 2',
      'FAIL src/a.ts > login rejects 1.3s\nAssertionError: expected 1 to be 2',
    ],
    [
      'Zeile und Spalte',
      'FAIL src/a.ts:12:5 > login rejects\nAssertionError: expected 1 to be 2',
      'FAIL src/a.ts:40:1 > login rejects\nAssertionError: expected 1 to be 2',
    ],
    [
      'Speicheradresse',
      'FAIL src/a.ts > login rejects\nAssertionError: expected 1 to be 2 at 0x7ffd1234',
      'FAIL src/a.ts > login rejects\nAssertionError: expected 1 to be 2 at 0x7ffe9999',
    ],
    [
      'absoluter Pfad',
      `FAIL ${ROOT}/src/a.ts > login rejects\nAssertionError: expected 1 to be 2`,
      base,
    ],
    [
      'ANSI-Farben',
      '\u001b[31mFAIL\u001b[39m src/a.ts > login rejects\nAssertionError: expected 1 to be 2',
      base,
    ],
    [
      'Randspalte eines vitest-Code-Frames',
      'FAIL src/a.ts > login rejects\n      5|   expect(1).toBe(2)\n       |             ^',
      'FAIL src/a.ts > login rejects\n     12|   expect(1).toBe(2)\n       |             ^',
    ],
    [
      'Randspalte eines jest-Code-Frames',
      'FAIL src/a.ts > login rejects\n    > 12 |   expect(1).toBe(2);\n      13 | });',
      'FAIL src/a.ts > login rejects\n    > 140 |   expect(1).toBe(2);\n      141 | });',
    ],
    [
      'Leerraum',
      'FAIL   src/a.ts >  login rejects\r\n\r\nAssertionError:  expected 1 to be 2  ',
      base,
    ],
  ])('%s', (_name, a, b) => {
    expect(fp(a)).toBe(fp(b));
    expect(fp(a)).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('anderer Testname ergibt anderen Fingerprint', () => {
    expect(fp(base)).not.toBe(fp(base.replace('login rejects', 'logout works')));
  });

  it('der Index des Kommandos geht ein', () => {
    expect(fp(base, 0)).not.toBe(fp(base, 1));
  });

  it('mehrere Kommandos: Reihenfolge und Zahl zählen', () => {
    const one = verifyFingerprint([{ index: 1, output: 'x' }], ROOT);
    const two = verifyFingerprint(
      [
        { index: 0, output: 'y' },
        { index: 1, output: 'x' },
      ],
      ROOT,
    );
    expect(one).not.toBe(two);
  });
});

describe('normalizeErrorLines', () => {
  it('lässt leere Zeilen fallen und kürzt Root mit Slash am Ende', () => {
    expect(normalizeErrorLines('\n/work/repo/a.ts:1:2 boom\n\n', '/work/repo/')).toEqual([
      'a.ts boom',
    ]);
  });

  it('kürzt die Randspalte eines Code-Frames auf den Strich, nicht Striche im Text', () => {
    expect(normalizeErrorLines('  5| a\n> 12 | b\n   | ^\nx | y', ROOT)).toEqual([
      '| a',
      '| b',
      '| ^',
      'x | y',
    ]);
  });

  it('leerer Root kürzt nichts', () => {
    expect(normalizeErrorLines('/x/a.ts boom', '')).toEqual(['/x/a.ts boom']);
  });

  it('entfernt Zeilenangaben in Klammern und im Fließtext', () => {
    expect(normalizeErrorLines('a.ts(12,5): error\nat line 7 col 3 bad', ROOT)).toEqual([
      'a.ts: error',
      'at bad',
    ]);
  });
});

describe('conflictFingerprint', () => {
  it('ist unabhängig von der Reihenfolge', () => {
    expect(conflictFingerprint(['b', 'a'])).toBe(conflictFingerprint(['a', 'b']));
  });
  it('unterscheidet Dateimengen und verändert die Eingabe nicht', () => {
    const files = ['b', 'a'];
    expect(conflictFingerprint(files)).not.toBe(conflictFingerprint(['a']));
    expect(files).toEqual(['b', 'a']);
    expect(conflictFingerprint(['a'])).toMatch(/^sha256:[0-9a-f]{64}$/);
  });
});

describe('classify', () => {
  const h = (...fps: string[]) => fps.map((fingerprint, i) => ({ round: i + 1, fingerprint }));
  it.each([
    ['[A] + A', h('A'), 'A', 'repeated'],
    ['[A,B] + B', h('A', 'B'), 'B', 'repeated'],
    ['[A,B] + A', h('A', 'B'), 'A', 'oscillation'],
    ['[A,B] + C', h('A', 'B'), 'C', undefined],
    ['leer + A', h(), 'A', undefined],
  ])('%s', (_name, history, next, expected) => {
    expect(classify(next, history)).toBe(expected);
  });

  it('die jüngste Runde zählt nach round, nicht nach Position', () => {
    expect(
      classify('A', [
        { round: 2, fingerprint: 'A' },
        { round: 1, fingerprint: 'B' },
      ]),
    ).toBe('repeated');
  });
});
