import { mkdir } from 'node:fs/promises';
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

/**
 * Ergänzt `config.jsonc` um die Werte aus `sets`, ohne bestehende Werte und Kommentare
 * anzufassen (`backstube.md §2.3.5`). Das Ergebnis muss `LoopConfigSchema` bestehen, sonst
 * fliegt `validation` und die Datei bleibt, wie sie ist. Lesen, Ändern und Schreiben laufen
 * unter dem Lock `config.lock` neben der Datei; geschrieben wird per `writeFileAtomic`.
 */
export async function updateLoopConfig(
  file: string,
  sets: readonly ConfigSet[],
): Promise<LoopConfig> {
  await mkdir(dirname(file), { recursive: true });
  return withFileLock(join(dirname(file), 'config.lock'), async () => {
    let text = (await readConfigText(file)) ?? '{}\n';
    // Wie die User-Config: nur die betroffene Stelle ändert sich (`modify` formatiert den Vorgänger neu).
    for (const { path, value } of sets) text = applyConfigEdit(text, path, value);
    const errors: ParseError[] = [];
    const parsed: unknown = parse(text, errors, { allowTrailingComma: true });
    const first = errors[0];
    if (first) {
      const line = text.slice(0, first.offset).split('\n').length;
      throw new BackeError('validation', m.syntax(file, line, printParseErrorCode(first.error)));
    }
    const result = LoopConfigSchema.safeParse(parsed);
    if (!result.success) throw schemaError(file, result.error);
    await writeFileAtomic(file, text);
    return result.data;
  });
}
