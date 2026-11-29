import { randomBytes } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { type ParseError, parse, printParseErrorCode } from 'jsonc-parser';
import { applyConfigEdit, readConfigText } from '../context/user-config.ts';
import { BackeError, schemaError } from '../core/errors.ts';
import { m } from './config.messages.ts';
import { type LoopConfig, LoopConfigSchema } from './config.ts';

export type ConfigSet = { path: (string | number)[]; value: unknown };

/**
 * Ergänzt `config.jsonc` um die Werte aus `sets`, ohne bestehende Werte und Kommentare
 * anzufassen (`backstube.md §2.3.5`). Das Ergebnis muss `LoopConfigSchema` bestehen, sonst
 * fliegt `validation` und die Datei bleibt, wie sie ist; geschrieben wird per Temp-Datei
 * im selben Verzeichnis und `rename`.
 */
export async function updateLoopConfig(
  file: string,
  sets: readonly ConfigSet[],
): Promise<LoopConfig> {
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

  await mkdir(dirname(file), { recursive: true });
  const tmp = join(
    dirname(file),
    `.${basename(file)}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`,
  );
  try {
    await writeFile(tmp, text);
    await rename(tmp, file);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
  return result.data;
}
