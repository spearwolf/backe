import { createHash } from 'node:crypto';

// Normalisierung nach backstube.md §2.7.2: eine feste Folge von Ersetzungen, die Reihenfolge ist Teil des Vertrags.
// biome-ignore lint/suspicious/noControlCharactersInRegex: ESC leitet ANSI-Sequenzen ein
export const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
// Randspalte eines Code-Frames (vitest `  5| `, jest `> 12 | `): die Zeilennummer wandert mit dem Code.
const GUTTER = /^\s*>?\s*\d+\s*\|/;
const TIMESTAMP =
  /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?|\b\d{2}:\d{2}:\d{2}(?:[.,]\d+)?\b/g;
const DURATION = /\b\d+(?:\.\d+)?\s?(?:ms|µs|us|ns|s|sec|secs|min|m)\b/g;
const LINE_COLUMN =
  /(?<=[\w)\]]):\d+(?::\d+)?\b|\((?:line )?\d+(?:,\s?\d+)?\)|\bline \d+(?:,? col(?:umn)? \d+)?/gi;
const ADDRESS = /\b0x[0-9a-f]+\b/gi;
const WHITESPACE = /\s+/g;

const stripRepoRoot = (text: string, repoRoot: string): string => {
  const root = repoRoot.replace(/\/+$/, '');
  return root === '' ? text : text.split(`${root}/`).join('');
};

/**
 * Normalisierte, nicht leere Fehlerzeilen: ANSI → Pfade → Randspalte von Code-Frames → Zeitstempel →
 * Dauern → Zeilen/Spalten → Adressen → Leerraum.
 */
export const normalizeErrorLines = (text: string, repoRoot: string): string[] =>
  stripRepoRoot(text.replace(ANSI, ''), repoRoot)
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(GUTTER, '|')
        .replace(TIMESTAMP, '')
        .replace(DURATION, '')
        .replace(LINE_COLUMN, '')
        .replace(ADDRESS, '')
        .replace(WHITESPACE, ' ')
        .trim(),
    )
    .filter((line) => line !== '');

const sha256 = (data: string): string =>
  `sha256:${createHash('sha256').update(data).digest('hex')}`;

/** `conflict`: SHA-256 über die sortierte, mit Zeilenumbruch verbundene Liste der Konfliktdateien. */
export const conflictFingerprint = (files: readonly string[]): string =>
  sha256([...files].sort().join('\n'));

/** `verify_failed`: je fehlgeschlagenem Kommando Index und normalisierte Fehlerzeilen. */
export const verifyFingerprint = (
  failed: readonly { index: number; output: string }[],
  repoRoot: string,
): string =>
  sha256(
    failed
      .map((f) => `${f.index}\n${normalizeErrorLines(f.output, repoRoot).join('\n')}`)
      .join('\n\n'),
  );

export type LoopVerdict = 'repeated' | 'oscillation' | undefined;

/** Wiederholung: gleich der jüngsten Runde; Oszillation: gleich einer früheren (backstube.md §2.7.4). */
export const classify = (
  next: string,
  history: readonly { round: number; fingerprint: string }[],
): LoopVerdict => {
  if (history.length === 0) return undefined;
  const latest = history.reduce((a, b) => (b.round > a.round ? b : a));
  if (latest.fingerprint === next) return 'repeated';
  return history.some((h) => h.fingerprint === next) ? 'oscillation' : undefined;
};
