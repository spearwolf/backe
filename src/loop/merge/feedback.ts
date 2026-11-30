import type { FailureKind } from '../db/tables.ts';
import { ANSI } from './fingerprint.ts';

/** Feldnamen wie in backstube.md §2.7.1. */
export type FeedbackObject = {
  kind: FailureKind;
  round: number;
  base: string;
  files: string[];
  summary: string;
  fingerprint: string;
  history: { round: number; kind: FailureKind; fingerprint: string }[];
  since: string[];
  log?: string;
};

export const SUMMARY_MAX_LINES = 60;
export const SUMMARY_MAX_BYTES = 8192;

// Pfade mit Zeilenangabe (`a/b.ts:12`, `a/b.ts(12,3)`); absolute Pfade außerhalb des Repos und URLs fallen heraus.
const FILE_REF = /(?<![\w/.:@+-])((?:[\w@.+-]+\/)*[\w@.+-]+\.[A-Za-z0-9]+)(?=:\d|\(\d)/g;

/** Repo-relative Pfade aus Fehlerzeilen, sortiert und ohne Dubletten. */
export const filesFromOutput = (output: string, repoRoot: string): string[] => {
  const root = repoRoot.replace(/\/+$/, '');
  let text = output.replace(ANSI, '');
  if (root !== '') text = text.split(`${root}/`).join('');
  const files = new Set<string>();
  for (const [, match = ''] of text.matchAll(FILE_REF)) {
    const file = match.replace(/^(?:\.\/)+/, '');
    if (file !== '' && !file.startsWith('..')) files.add(file);
  }
  return [...files].sort();
};

const byteLength = (s: string): number => Buffer.byteLength(s, 'utf8');

/** Höchstens 60 Zeilen und 8 KiB vom Anfang der Ausgabe (backstube.md §2.7.1). */
const truncate = (output: string): string => {
  const lines = output.split(/\r?\n/).slice(0, SUMMARY_MAX_LINES);
  let summary = lines.join('\n');
  while (byteLength(summary) > SUMMARY_MAX_BYTES) {
    if (lines.length > 1) {
      lines.pop();
      summary = lines.join('\n');
    } else {
      // Eine einzelne überlange Zeile: auf Zeichen kürzen, nie mitten in einem Mehrbyte-Zeichen.
      summary = [...summary].slice(0, Math.floor(summary.length / 2)).join('');
      lines[0] = summary;
    }
  }
  return summary;
};

/** Baut das Feedback-Objekt; `output` wird ohne ANSI-Sequenzen zu `summary` gekürzt und nicht mitgeführt. */
export const buildFeedback = (
  i: Omit<FeedbackObject, 'summary'> & { output: string },
): FeedbackObject => {
  const { output, ...rest } = i;
  return { ...rest, summary: truncate(output.replace(ANSI, '')) };
};
