/**
 * Atomares Schreiben und Löschen von Dateien unter der Backlog-Wurzel.
 */
import { chmod, lstat, mkdir, rm, rmdir, stat } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { writeFileAtomic } from '../context/atomic-write.ts';
import { BackeError } from '../core/errors.ts';
import { isIssueId, shardOf } from '../core/ids.ts';
import { m } from './files.messages.ts';

export { atomicTempPath, isAtomicTemp, writeFileAtomic } from '../context/atomic-write.ts';

/**
 * `recursive` gilt nur zusammen mit `content: null` und nur für ein Issue-Verzeichnis
 * `issues/<shard>/<id>`; es löscht das Verzeichnis samt Inhalt. `executable` setzt (oder löscht)
 * die Ausführungsbits einer geschriebenen Datei, Git-Modus 100755 statt 100644; ohne bleibt der
 * Modus einer bestehenden Datei, wie er ist.
 */
export type FileChange = {
  path: string;
  content: string | Uint8Array | null;
  recursive?: true;
  executable?: boolean;
};

/** Fehlt der Pfad (oder ist ein Vorfahr kein Verzeichnis)? Nur `ENOENT` und `ENOTDIR` zählen so. */
export function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/**
 * Fehlt genau dieser Pfad (`ENOENT`)? Enger als `isMissing`: Ist ein Vorfahr eine Datei
 * (`ENOTDIR`), ist das ein Fehler, den der Aufrufer meldet.
 */
export function isNotFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

/** Macht aus einem unerwarteten Dateisystemfehler eine `unexpected`-Meldung `<pfad>: <code>`. */
export function fsFailure(path: string, error: unknown): BackeError {
  if (error instanceof BackeError) return error;
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return new BackeError('unexpected', `${path}: ${code ?? String(error)}`, { details: { path } });
}

/** Gibt es `path`? `false` nur bei `ENOENT`/`ENOTDIR`; jeder andere Fehler ist `unexpected`. */
export async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw fsFailure(path, error);
  }
}

/** Verzeichnisse, die beim Aufräumen nie entfernt werden. */
const PROTECTED_DIRS: ReadonlySet<string> = new Set([
  'issues',
  'projects',
  'sprints',
  'repos',
  'users',
  '.backe',
]);

export function assertRelative(path: string): void {
  const segments = path.split('/');
  if (
    path === '' ||
    path === '.' ||
    path.startsWith('/') ||
    path.endsWith('/') ||
    segments.includes('..') ||
    posix.normalize(path) !== path
  ) {
    throw new BackeError('validation', m.invalidPath(path), {
      hint: m.invalidPathHint,
    });
  }
  // Groß-/Kleinschreibung egal, weil APFS und NTFS `.GIT` auf `.git` abbilden. Die NTFS-Aliase
  // (`git~1`, `.git::$INDEX_ALLOCATION`) sind Aufgabe des Windows-Supports (backe.md §4.2).
  if (segments.some((s) => s.toLowerCase() === '.git')) {
    throw new BackeError('validation', m.pathUnderGit(path), {
      hint: m.pathUnderGitHint,
    });
  }
}

/** `issues/<shard>/<id>` mit gültiger ID im passenden Shard: das einzige rekursiv löschbare Ziel. */
export function isIssueDirPath(path: string): boolean {
  const [dir, shard, id, ...rest] = path.split('/');
  return (
    dir === 'issues' &&
    rest.length === 0 &&
    id !== undefined &&
    isIssueId(id) &&
    shardOf(id) === shard
  );
}

export function assertRecursiveAllowed(change: FileChange): void {
  if (change.recursive !== true) return;
  if (change.content !== null || !isIssueDirPath(change.path)) {
    throw new BackeError('validation', m.recursiveDeleteNotAllowed(change.path), {
      hint: m.recursiveDeleteHint,
    });
  }
}

/** Wirft, wenn eine vorhandene Pfadkomponente unterhalb von `root` ein Symlink ist. */
async function assertNoSymlinks(root: string, path: string): Promise<void> {
  let current = root;
  for (const segment of path.split('/')) {
    current = join(current, segment);
    let isLink: boolean;
    try {
      isLink = (await lstat(current)).isSymbolicLink();
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return;
      throw err;
    }
    if (isLink) {
      throw new BackeError('validation', m.symlinkInBacklog(path), {
        hint: m.symlinkHint,
      });
    }
  }
}

/** Entfernt leer gewordene Verzeichnisse aufwärts, bis zum ersten nicht leeren oder geschützten. */
async function pruneEmptyDirs(root: string, relFile: string): Promise<void> {
  let dir = dirname(relFile);
  while (dir !== '.' && !PROTECTED_DIRS.has(dir)) {
    try {
      await rmdir(join(root, dir));
    } catch {
      return; // nicht leer oder schon weg
    }
    dir = dirname(dir);
  }
}

/**
 * Wendet die Änderungen der Reihe nach an: Schreiben per Temp-Datei + `rename`, `null` löscht.
 * Bei einem Fehler bleiben bereits angewendete Änderungen bestehen; Rollback ist Sache des Aufrufers.
 */
export async function applyFileChanges(
  root: string,
  changes: readonly FileChange[],
): Promise<void> {
  for (const change of changes) {
    assertRelative(change.path);
    assertRecursiveAllowed(change);
  }
  for (const change of changes) await assertNoSymlinks(root, change.path);
  for (const { path, content, recursive, executable } of changes) {
    const abs = join(root, path);
    if (content === null) {
      await rm(abs, recursive ? { recursive: true, force: true } : { force: true });
      await pruneEmptyDirs(root, path);
    } else {
      await mkdir(dirname(abs), { recursive: true });
      await writeFileAtomic(abs, content);
      if (executable !== undefined) {
        const mode = (await stat(abs)).mode & 0o7777;
        await chmod(abs, executable ? mode | 0o111 : mode & ~0o111);
      }
    }
  }
}
