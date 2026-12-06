import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { findNodeAtLocation, parseTree } from 'jsonc-parser';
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

/**
 * Der erste Key `backlogs.<n>.path` oder `backlogs.<n>.paths` (repos.md §2.2, §2.8): `validation`
 * mit `datei:zeile` und dem Hinweis, den Pfad zu importieren; bei `paths` gilt der erste Wert.
 */
export function legacyKeyError(text: string, file: string): BackeError | undefined {
  const root = parseTree(text);
  const names = root && findNodeAtLocation(root, ['backlogs'])?.children;
  for (const name of names?.map((n) => n.children?.[0]?.value) ?? []) {
    for (const key of ['path', 'paths']) {
      const node = root && findNodeAtLocation(root, ['backlogs', name, key]);
      if (node === undefined || node.parent === undefined) continue;
      const line = text.slice(0, node.parent.offset).split('\n').length;
      const value = key === 'path' ? node.value : node.children?.[0]?.children?.[1]?.value;
      return new BackeError('validation', m.legacyKey(file, line, `backlogs.${name}.${key}`), {
        hint: `backe backlog import ${typeof value === 'string' ? value : '<path>'}`,
      });
    }
  }
  return undefined;
}

/** Entfernt die Legacy-Keys, damit ein Aufrufer die Config trotzdem sehen kann. */
function withoutLegacyKeys(value: unknown): unknown {
  const backlogs = (value as { backlogs?: Record<string, Record<string, unknown>> } | null)
    ?.backlogs;
  for (const entry of Object.values(backlogs ?? {})) {
    if (entry !== null && typeof entry === 'object') {
      delete entry.path;
      delete entry.paths;
    }
  }
  return value;
}

/**
 * Parst Text als User-Config; Syntaxfehler mit `datei:zeile`, Legacy-Keys mit `legacyKeyError`,
 * Schemafehler je Issue eine Zeile. Mit `allowLegacy` werden die Legacy-Keys übergangen.
 */
export function parseUserConfigText(
  text: string,
  file: string,
  opts: { allowLegacy?: true } = {},
): UserConfig {
  const parsed = readJsonc(text, file);
  // Top-level `repos` (kanonische URL → Pfad) überträgt die Umstellung beim nächsten Aufruf in die
  // Bindungen (repos.md §2.11); bis dahin wird er übergangen, statt jeden Befehl zu blockieren.
  if (parsed !== null && typeof parsed === 'object') delete (parsed as { repos?: unknown }).repos;
  if (opts.allowLegacy === undefined) {
    const legacy = legacyKeyError(text, file);
    if (legacy !== undefined) throw legacy;
  }
  const result = UserConfigSchema.safeParse(
    opts.allowLegacy === undefined ? parsed : withoutLegacyKeys(parsed),
  );
  if (result.success) return result.data;
  throw schemaError(file, result.error);
}

export async function readUserConfig(backeHome: string): Promise<UserConfig> {
  return (await readUserConfigFile(backeHome)).config;
}

/** Die Config wie `readUserConfig`, aber ohne an `backlogs.<n>.path`/`paths` zu scheitern (für `backlog import`). */
export async function readUserConfigAllowLegacy(backeHome: string): Promise<UserConfig> {
  const file = userConfigPath(backeHome);
  const text = await readConfigText(file);
  return text === undefined ? {} : parseUserConfigText(text, file, { allowLegacy: true });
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
 * `edit` sieht die frisch gelesene Config und ihren Text (fehlt die Datei: `{}`) und darf asynchron
 * sein; ein Edit mit `value: undefined` entfernt den Key.
 * Das Ergebnis wird gegen das Schema geprüft, bevor etwas geschrieben wird. Mit `allowLegacy` sieht
 * `edit` die Config trotz `backlogs.<n>.path`; geprüft wird erst das Ergebnis.
 */
export async function updateUserConfig(
  backeHome: string,
  edit: (
    current: UserConfig,
    text: string,
  ) => readonly ConfigEdit[] | Promise<readonly ConfigEdit[]>,
  opts: { allowLegacy?: true } = {},
): Promise<UserConfig> {
  await mkdir(backeHome, { recursive: true, mode: 0o700 });
  return withFileLock(configLockPath(backeHome), async () => {
    const file = userConfigPath(backeHome);
    const text = (await readConfigText(file)) ?? '{}\n';
    const current = parseUserConfigText(text, file, opts);
    const edits = await edit(current, text);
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
