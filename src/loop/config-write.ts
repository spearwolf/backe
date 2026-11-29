import { mkdir, rmdir } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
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
 * Entfernt die Verzeichnisse von `dir` aufwärts bis einschließlich `created`, solange sie leer
 * sind. `rmdir` lässt ein nicht leeres Verzeichnis stehen, etwa wenn ein paralleler Aufruf dort
 * inzwischen geschrieben hat.
 */
async function removeCreated(dir: string, created: string): Promise<void> {
  const depth = relative(created, dir)
    .split(sep)
    .filter((s) => s !== '').length;
  let current = dir;
  for (let i = 0; i <= depth; i++) {
    try {
      await rmdir(current);
    } catch {
      return;
    }
    current = dirname(current);
  }
}

/**
 * Ergänzt `config.jsonc` um die Werte aus `sets`, ohne bestehende Werte und Kommentare
 * anzufassen (`backstube.md §2.3.5`), und liefert die geparste Config mit angewandten Defaults.
 * Ein Syntaxfehler der vorhandenen Datei oder ein Ergebnis, das `LoopConfigSchema` nicht besteht,
 * ist `validation`; zerstört erst ein Edit die Syntax, ist das `unexpected`. In jedem dieser Fälle
 * bleibt die Datei, wie sie ist, und Verzeichnisse, die erst dieser Aufruf angelegt hat, werden
 * wieder entfernt. Lesen, Ändern und Schreiben laufen unter dem Lock `config.lock` neben der
 * Datei; geschrieben wird per `writeFileAtomic`.
 */
export async function updateLoopConfig(
  file: string,
  sets: readonly ConfigSet[],
): Promise<LoopConfig> {
  const dir = dirname(file);
  // Der Lock liegt neben der Datei und braucht das Verzeichnis schon vor der Prüfung.
  const created = await mkdir(dir, { recursive: true });
  try {
    return await withFileLock(join(dir, 'config.lock'), async () => {
      const current = await readConfigText(file);
      if (current !== undefined) {
        const read = parseText(current, file);
        if ('syntax' in read) throw new BackeError('validation', read.syntax);
      }
      let text = current ?? '{}\n';
      // Wie die User-Config: nur die betroffene Stelle ändert sich (`modify` formatiert den Vorgänger neu).
      for (const { path, value } of sets) text = applyConfigEdit(text, path, value);
      const parsed = parseText(text, file);
      // Die Datei war lesbar, also hat der Edit die Syntax zerstört, nicht der User.
      if ('syntax' in parsed) throw new BackeError('unexpected', m.editNotApplied(file));
      const result = LoopConfigSchema.safeParse(parsed.value);
      if (!result.success) throw schemaError(file, result.error);
      await writeFileAtomic(file, text);
      return result.data;
    });
  } catch (error) {
    if (created !== undefined) await removeCreated(dir, created);
    throw error;
  }
}
