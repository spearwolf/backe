import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { applyConfigEdit } from '../core/config-edit.ts';
import { BackeError, schemaError } from '../core/errors.ts';
import { type UserConfig, UserConfigSchema } from '../core/schemas.ts';
import { readJsonc } from '../store/jsonc.ts';
import { writeFileAtomic } from './atomic-write.ts';
import { withFileLock } from './lock.ts';
import { m } from './user-config.messages.ts';

export type ConfigEdit = { path: readonly (string | number)[]; value: unknown };

export function userConfigPath(backeHome: string): string {
  return join(backeHome, 'config.jsonc');
}

/** Lock-Datei, unter der die User-Config geändert und ein Clone abgeschlossen wird. */
export function configLockPath(backeHome: string): string {
  return join(backeHome, 'config.lock');
}

/** Text der Config-Datei; fehlt sie, `undefined`. */
export async function readConfigText(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Parst Text als User-Config; Syntaxfehler mit `datei:zeile`, Schemafehler je Issue eine Zeile. */
export function parseUserConfigText(text: string, file: string): UserConfig {
  const result = UserConfigSchema.safeParse(readJsonc(text, file));
  if (result.success) return result.data;
  throw schemaError(file, result.error);
}

export async function readUserConfig(backeHome: string): Promise<UserConfig> {
  return (await readUserConfigFile(backeHome)).config;
}

/** Text (falls die Datei existiert) und geparste Config aus genau einem Lesen. */
export async function readUserConfigFile(
  backeHome: string,
): Promise<{ text?: string; config: UserConfig }> {
  const file = userConfigPath(backeHome);
  const text = await readConfigText(file);
  return text === undefined ? { config: {} } : { text, config: parseUserConfigText(text, file) };
}

/**
 * Ändert die User-Config unter Datei-Lock und erhält Kommentare und Formatierung.
 * `edit` sieht die frisch gelesene Config; ein Edit mit `value: undefined` entfernt den Key.
 * Das Ergebnis wird gegen das Schema geprüft, bevor etwas geschrieben wird.
 */
export async function updateUserConfig(
  backeHome: string,
  edit: (current: UserConfig) => readonly ConfigEdit[],
): Promise<UserConfig> {
  await mkdir(backeHome, { recursive: true, mode: 0o700 });
  return withFileLock(configLockPath(backeHome), async () => {
    const file = userConfigPath(backeHome);
    const text = (await readConfigText(file)) ?? '{}\n';
    const current = parseUserConfigText(text, file);
    const edits = edit(current);
    if (edits.length === 0) return current;
    let next = text;
    for (const { path, value } of edits) next = applyConfigEdit(next, path, value);
    try {
      readJsonc(next, file);
    } catch {
      // Der Edit selbst hat die Syntax zerstört, nicht der User: Datei bleibt unangetastet.
      throw new BackeError('unexpected', m.editNotApplied(file));
    }
    const updated = parseUserConfigText(next, file);
    await writeFileAtomic(file, next);
    return updated;
  });
}
