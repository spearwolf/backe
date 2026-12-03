/**
 * Refs im Format `files` im eigenen Prozess lesen (backe.md §2.26): lose Ref-Dateien und
 * `packed-refs`. git schreibt Refs über `<ref>.lock` und Umbenennen, `packed-refs` als Ganzes;
 * gelesen wird darum erst die lose Datei und, fehlt sie gerade, `packed-refs` in einem Zug.
 */
import { type Dirent, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { BackeError } from '../../core/errors.ts';
import { type RepoProfile, readIfExists } from './profile.ts';
import { m } from './refs.messages.ts';

export type Head = { symref?: string; oid?: string };

type Ref = { oid: string } | { symref: string };

/** Wie `SYMREF_MAXDEPTH` in git: so viele Refs liest eine Auflösung höchstens. */
const MAX_DEPTH = 5;

/** Refs, die jeder Worktree für sich hat; sie liegen nie in `packed-refs`. */
const PER_WORKTREE = /^refs\/(?:bisect|worktree|rewritten)\//;

/** Name nach `git check-ref-format`: Root-Ref (`HEAD`, `ORIG_HEAD`) oder unter `refs/`. */
export function isValidName(name: string): boolean {
  if (/^[A-Z][A-Z_-]*$/.test(name)) return true;
  return (
    name.startsWith('refs/') &&
    // biome-ignore lint/suspicious/noControlCharactersInRegex: Steuerzeichen sind in Ref-Namen verboten.
    !/\.\.|@\{|[\x00-\x20\x7f~^:?*[\\]|\.$/.test(name) &&
    name.split('/').every((part) => part !== '' && !part.startsWith('.') && !part.endsWith('.lock'))
  );
}

function checkName(name: string): void {
  if (!isValidName(name)) throw new BackeError('validation', m.invalidRefName(name));
}

/** Root-Refs und per-Worktree-Refs liegen im `gitDir`, alle anderen im `commonDir`. */
function isShared(name: string): boolean {
  return name.startsWith('refs/') && !PER_WORKTREE.test(name);
}

function oidPattern(profile: RepoProfile): string {
  return `[0-9a-fA-F]{${profile.objectFormat === 'sha1' ? 40 : 64}}`;
}

/** Lose Ref-Datei nach `parse_loose_ref_contents`; `undefined`, wenn es sie (gerade) nicht gibt. */
function readLoose(profile: RepoProfile, name: string): Ref | undefined {
  const file = join(isShared(name) ? profile.commonDir : profile.gitDir, name);
  const text = readIfExists(file);
  if (text === undefined) return undefined;
  const sym = /^ref:\s*(.*?)\s*$/s.exec(text);
  if (sym !== null) {
    const symref = sym[1] as string;
    if (!isValidName(symref)) throw new BackeError('unexpected', m.invalidRef(file));
    return { symref };
  }
  const oid = new RegExp(`^(${oidPattern(profile)})(?:\\s|$)`).exec(text);
  if (oid === null) throw new BackeError('unexpected', m.invalidRef(file));
  return { oid: (oid[1] as string).toLowerCase() };
}

/** Alle Einträge aus `packed-refs` (Name → OID); Peeled-Zeilen (`^…`) zählen nicht. */
function readPacked(profile: RepoProfile): Map<string, string> {
  const file = join(profile.commonDir, 'packed-refs');
  const refs = new Map<string, string>();
  const text = readIfExists(file);
  if (!text) return refs;
  const lines = text.split('\n');
  if (lines.pop() !== '')
    throw new BackeError('unexpected', m.invalidPackedRefs(file, lines.length + 1));
  const oid = oidPattern(profile);
  const entry = new RegExp(`^(${oid}) (refs/\\S+)$`);
  const peeled = new RegExp(`^\\^${oid}$`);
  let afterRef = false;
  for (const [i, line] of lines.entries()) {
    if (i === 0 && line.startsWith('# pack-refs with:')) continue;
    if (afterRef && peeled.test(line)) {
      afterRef = false;
      continue;
    }
    const match = entry.exec(line);
    if (match === null) throw new BackeError('unexpected', m.invalidPackedRefs(file, i + 1));
    refs.set(match[2] as string, (match[1] as string).toLowerCase());
    afterRef = true;
  }
  return refs;
}

/** Eine Ref ohne Auflösung: lose Datei, sonst Eintrag in `packed-refs`. */
function readRef(profile: RepoProfile, name: string): Ref | undefined {
  checkName(name);
  const loose = readLoose(profile, name);
  if (loose !== undefined || !isShared(name)) return loose;
  const oid = readPacked(profile).get(name);
  return oid === undefined ? undefined : { oid };
}

/**
 * OID der Ref `name` (voller Name wie `refs/heads/main` oder `HEAD`), symbolische Refs aufgelöst,
 * oder `undefined`, wenn sie (oder ihr Ziel) nicht existiert. Ungültiger Name oder Inhalt und zu
 * tief verschachtelte symbolische Refs werfen.
 */
export function resolveRef(profile: RepoProfile, name: string): string | undefined {
  let current = name;
  for (let depth = 0; depth < MAX_DEPTH; depth++) {
    const ref = readRef(profile, current);
    if (ref === undefined) return undefined;
    if ('oid' in ref) return ref.oid;
    current = ref.symref;
  }
  throw new BackeError('unexpected', m.symrefTooDeep(name));
}

/** HEAD des Worktrees: symbolisch (`symref`, ohne `oid` bei unborn) oder detached (nur `oid`). */
export function readHead(profile: RepoProfile): Head {
  const head = readRef(profile, 'HEAD');
  if (head === undefined)
    throw new BackeError('unexpected', m.invalidRef(join(profile.gitDir, 'HEAD')));
  if ('oid' in head) return head;
  const oid = resolveRef(profile, head.symref);
  return oid === undefined ? { symref: head.symref } : { symref: head.symref, oid };
}

/** Namen der losen Ref-Dateien unter `dir` (relativ zu `base`), rekursiv. */
function looseNames(dir: string, base: string): string[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return [];
    throw error;
  }
  return entries.flatMap((entry) =>
    entry.isDirectory()
      ? looseNames(join(dir, entry.name), `${base}${entry.name}/`)
      : [`${base}${entry.name}`],
  );
}

/**
 * Alle Refs des Worktrees, deren Name mit `prefix` (unter `refs/`) beginnt, wie
 * `git for-each-ref`: Name → OID, sortiert, symbolische aufgelöst, hängende ausgelassen.
 * Gemeinsame Refs kommen aus dem `commonDir`, per-Worktree-Refs (`refs/bisect/` …) aus dem
 * `gitDir`; Dateien mit ungültigem Namen (`*.lock`) zählen nicht.
 */
export function listRefs(profile: RepoProfile, prefix = 'refs/'): Map<string, string> {
  if (!prefix.startsWith('refs/')) throw new BackeError('validation', m.invalidRefName(prefix));
  const refs = new Map<string, string>();
  for (const [name, oid] of readPacked(profile)) {
    if (name.startsWith(prefix) && isShared(name)) refs.set(name, oid);
  }
  const dir = prefix.slice(0, prefix.lastIndexOf('/') + 1);
  const linked = profile.gitDir !== profile.commonDir;
  const names = looseNames(join(profile.commonDir, dir), dir).filter((n) => !linked || isShared(n));
  if (linked) names.push(...looseNames(join(profile.gitDir, dir), dir).filter((n) => !isShared(n)));
  for (const name of names) {
    if (!name.startsWith(prefix) || !isValidName(name)) continue;
    const loose = readLoose(profile, name);
    if (loose === undefined) continue;
    const oid = 'oid' in loose ? loose.oid : resolveRef(profile, loose.symref);
    if (oid === undefined) refs.delete(name);
    else refs.set(name, oid);
  }
  return new Map([...refs].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}
