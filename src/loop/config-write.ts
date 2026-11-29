import { dirname, join } from 'node:path';
import { type ParseError, parse, printParseErrorCode } from 'jsonc-parser';
import { writeFileAtomic } from '../context/atomic-write.ts';
import { withFileLock } from '../context/lock.ts';
import { readConfigText } from '../context/user-config.ts';
import { applyConfigEdit } from '../core/config-edit.ts';
import { BackeError, schemaError } from '../core/errors.ts';
import { m } from './config.messages.ts';
import { type LoopConfig, LoopConfigSchema } from './config.ts';

export type ConfigSet = { path: (string | number)[]; value: unknown };

/** Geparster Text oder die erste Syntaxfehlermeldung `datei:zeile: code`. */
function parseText(text: string, file: string): { value: unknown } | { syntax: string } {
  const errors: ParseError[] = [];
  const value: unknown = parse(text, errors, { allowTrailingComma: true });
  const first = errors[0];
  if (first === undefined) return { value };
  const line = text.slice(0, first.offset).split('\n').length;
  return { syntax: m.syntax(file, line, printParseErrorCode(first.error)) };
}

/**
 * Neuer Text und geparste Config nach `sets`. Ein Syntaxfehler von `current` ist `validation`
 * mit Zeile, ein Edit, der erst die Syntax zerstört, `unexpected`, ein Schemafehler `validation`.
 */
function nextConfig(
  current: string | undefined,
  sets: readonly ConfigSet[],
  file: string,
): { text: string; config: LoopConfig } {
  if (current !== undefined) {
    const read = parseText(current, file);
    if ('syntax' in read) throw new BackeError('validation', read.syntax);
  }
  let text = current ?? '{}\n';
  // Wie die User-Config: nur die betroffene Stelle ändert sich (`modify` formatiert den Vorgänger neu).
  for (const { path, value } of sets) text = applyConfigEdit(text, path, value);
  const parsed = parseText(text, file);
  // Der Ausgangstext war lesbar, also hat der Edit die Syntax zerstört, nicht der User.
  if ('syntax' in parsed) throw new BackeError('unexpected', m.editNotApplied(file));
  const result = LoopConfigSchema.safeParse(parsed.value);
  if (!result.success) throw schemaError(file, result.error);
  return { text, config: result.data };
}

/**
 * Ergänzt `config.jsonc` um die Werte aus `sets`, ohne bestehende Werte und Kommentare
 * anzufassen (`backstube.md §2.3.5`), und liefert die geparste Config mit angewandten Defaults.
 * Ein Syntaxfehler der vorhandenen Datei oder ein Ergebnis, das `LoopConfigSchema` nicht besteht,
 * ist `validation`; zerstört erst ein Edit die Syntax, ist das `unexpected`. In jedem dieser Fälle
 * bleibt die Datei, wie sie ist. Lesen, Ändern und Schreiben laufen unter dem Lock `config.lock`
 * neben der Datei, der das Verzeichnis anlegt; geschrieben wird per `writeFileAtomic`.
 */
export async function updateLoopConfig(
  file: string,
  sets: readonly ConfigSet[],
): Promise<LoopConfig> {
  // Fehlt die Datei, wird vorab ohne Lock geprüft: Scheitert schon das, entsteht kein Verzeichnis,
  // das wieder abzuräumen wäre und unter einem wartenden Aufruf verschwinden könnte. Scheitert
  // die Prüfung erst unter dem Lock, hat ein anderer die Datei inzwischen angelegt.
  if ((await readConfigText(file)) === undefined) nextConfig(undefined, sets, file);
  return withFileLock(join(dirname(file), 'config.lock'), async () => {
    const { text, config } = nextConfig(await readConfigText(file), sets, file);
    await writeFileAtomic(file, text);
    return config;
  });
}
