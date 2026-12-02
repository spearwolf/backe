/**
 * Profil eines Backlog-Repos für den Store im eigenen Prozess (backe.md §2.26): wo `gitDir`,
 * `commonDir` und die Objekte liegen und ob der Store das Repo überhaupt bedienen darf. Jedes Repo
 * außerhalb des bekannten Profils liefert `undefined` und läuft über die git-CLI.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export type ObjectFormat = 'sha1' | 'sha256';

export type RepoProfile = {
  gitDir: string;
  commonDir: string;
  objectFormat: ObjectFormat;
  objectsDir: string;
};

/** Eintrag der git-config; Section und Key klein, Subsection wie geschrieben, `undefined` = Key ohne `=`. */
export type ConfigEntry = {
  section: string;
  subsection: string | undefined;
  key: string;
  value: string | undefined;
};

/** Inhalt einer Datei oder `undefined`, wenn es sie nicht gibt; andere Lesefehler fliegen durch. */
export function readIfExists(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') return undefined;
    throw error;
  }
}

/** `gitdir:`-Verweis einer `.git`-Datei, relativ zu deren Verzeichnis aufgelöst. */
function gitDirOf(wc: string): string | undefined {
  const dotGit = join(wc, '.git');
  const text = readIfExists(dotGit);
  if (text === undefined) {
    if (existsSync(join(dotGit, 'HEAD'))) return dotGit;
    // Ohne `.git` nur ein Bare-Repo: das Verzeichnis selbst trägt HEAD.
    return existsSync(join(wc, 'HEAD')) && existsSync(join(wc, 'config')) ? wc : undefined;
  }
  const match = /^gitdir: (.+?)\r?\n?$/.exec(text);
  return match === null ? undefined : resolve(wc, match[1] as string);
}

/**
 * Profil für die Arbeitskopie (oder das Bare-Repo) `wc`, oder `undefined`, wenn der Store das
 * Repo nicht bedienen darf: Ref-Format außer `files`, unbekannte Extension, Partial Clone,
 * Shallow, `include`/`includeIf` in der Config (dahinter könnten Extensions stehen) oder eine
 * Config, die sich nicht lesen lässt. Kein Cache.
 */
export function openRepo(wc: string): RepoProfile | undefined {
  const gitDir = gitDirOf(wc);
  if (gitDir === undefined) return undefined;
  const commondir = readIfExists(join(gitDir, 'commondir'));
  const commonDir =
    commondir === undefined ? gitDir : resolve(gitDir, commondir.replace(/\r?\n$/, ''));
  if (existsSync(join(commonDir, 'shallow'))) return undefined;
  const text = readIfExists(join(commonDir, 'config'));
  const entries = text === undefined ? undefined : parseConfig(text);
  if (entries === undefined) return undefined;
  const objectFormat = servableFormat(entries);
  if (objectFormat === undefined) return undefined;
  return { gitDir, commonDir, objectFormat, objectsDir: join(commonDir, 'objects') };
}

/** Wahr, wenn git den Wert als `false` liest (`git_config_bool`). */
function isFalse(value: string | undefined): boolean {
  return value !== undefined && /^(?:|false|no|off|0+)$/i.test(value);
}

/** Objektformat, wenn die Config ein bedienbares Repo beschreibt, sonst `undefined`. */
function servableFormat(entries: readonly ConfigEntry[]): ObjectFormat | undefined {
  let version = 0;
  let objectFormat: ObjectFormat = 'sha1';
  const extensions = new Map<string, string | undefined>();
  for (const { section, subsection, key, value } of entries) {
    if (section === 'include' || section === 'includeif') return undefined;
    if (section === 'remote' && key === 'promisor' && !isFalse(value)) return undefined;
    if (section === 'core' && subsection === undefined && key === 'repositoryformatversion') {
      if (value === undefined || !/^\s*\d+\s*$/.test(value)) return undefined;
      version = Number(value);
    }
    if (section === 'extensions' && subsection === undefined) extensions.set(key, value);
  }
  if (version !== 0 && version !== 1) return undefined;
  for (const [key, value] of extensions) {
    // Version 0 kennt von den Extensions nur `worktreeConfig`; alles andere wäre geraten.
    if (key === 'worktreeconfig') continue;
    if (version === 0) return undefined;
    if (key === 'objectformat' && (value === 'sha1' || value === 'sha256')) objectFormat = value;
    else if (key !== 'refstorage' || value !== 'files') return undefined;
  }
  return objectFormat;
}

const KEY_CHAR = /[A-Za-z0-9-]/;

/**
 * Parser für die git-config-Syntax nach `config.c`: Sections (`[a]`, `[a "Sub"]`, `[a.sub]`),
 * Keys case-insensitiv, Werte mit Quotes, Escapes (`\n \t \b \\ \"`), Fortsetzung per `\` am
 * Zeilenende und Kommentare (`#`, `;`). `undefined` bei einem Syntaxfehler, den auch git meldet.
 */
export function parseConfig(text: string): ConfigEntry[] | undefined {
  const src = text.replace(/^﻿/, '').replace(/\r\n/g, '\n');
  const entries: ConfigEntry[] = [];
  let section: string | undefined;
  let subsection: string | undefined;
  let i = 0;
  const peek = (): string => src[i] ?? '\n';
  while (i < src.length) {
    const c = src[i++] as string;
    if (/\s/.test(c)) continue;
    if (c === '#' || c === ';') {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (c === '[') {
      const header = /^([A-Za-z0-9.-]+)(?:\]|[ \t]+")/.exec(src.slice(i));
      if (header === null) return undefined;
      const name = (header[1] as string).toLowerCase();
      i += (header[0] as string).length;
      if ((header[0] as string).endsWith(']')) {
        const dot = name.indexOf('.');
        section = dot === -1 ? name : name.slice(0, dot);
        subsection = dot === -1 ? undefined : name.slice(dot + 1);
        continue;
      }
      let sub = '';
      for (;;) {
        let ch = peek();
        i++;
        if (ch === '\n') return undefined;
        if (ch === '"') break;
        if (ch === '\\') {
          ch = peek();
          i++;
          if (ch === '\n') return undefined;
        }
        sub += ch;
      }
      if (peek() !== ']') return undefined;
      i++;
      section = name;
      subsection = sub;
      continue;
    }
    if (!/[A-Za-z]/.test(c) || section === undefined) return undefined;
    let key = c.toLowerCase();
    while (i < src.length && KEY_CHAR.test(src[i] as string))
      key += (src[i++] as string).toLowerCase();
    while (peek() === ' ' || peek() === '\t') i++;
    let value: string | undefined;
    if (peek() !== '\n') {
      if (peek() !== '=') return undefined;
      i++;
      const parsed = parseValue(src, i);
      if (parsed === undefined) return undefined;
      [value, i] = parsed;
    }
    entries.push({ section, subsection, key, value });
  }
  return entries;
}

const ESCAPES: Record<string, string> = { n: '\n', t: '\t', b: '\b', '\\': '\\', '"': '"' };

/** Wert ab `start` bis zum Zeilenende nach `parse_value` in `config.c`; liefert Wert und Ende. */
function parseValue(src: string, start: number): [string, number] | undefined {
  let value = '';
  let quote = false;
  let comment = false;
  // Länge ohne Leerraum am Ende; 0 heißt: zuletzt kein ungequoteter Leerraum.
  let trimLen = 0;
  let i = start;
  for (;;) {
    const c = src[i++] ?? '\n';
    if (c === '\n') {
      if (quote) return undefined;
      return [trimLen ? value.slice(0, trimLen) : value, i];
    }
    if (comment) continue;
    if (/\s/.test(c) && !quote) {
      if (!trimLen) trimLen = value.length;
      if (value.length) value += c;
      continue;
    }
    if (!quote && (c === ';' || c === '#')) {
      comment = true;
      continue;
    }
    trimLen = 0;
    if (c === '\\') {
      const next = src[i++] ?? '\n';
      if (next === '\n') continue;
      const escaped = ESCAPES[next];
      if (escaped === undefined) return undefined;
      value += escaped;
      continue;
    }
    if (c === '"') {
      quote = !quote;
      continue;
    }
    value += c;
  }
}
