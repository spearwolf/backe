/**
 * Atomares Schreiben per Temp-Datei + `rename`, geteilt von Store und Loop.
 */
import { randomBytes } from 'node:crypto';
import { chmod, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

/** Pfad der Temp-Datei, über die `writeFileAtomic` nach `target` schreibt (`.<name>.tmp-<pid>-<hex>`). */
export function atomicTempPath(target: string): string {
  return join(
    dirname(target),
    `.${basename(target)}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`,
  );
}

/** Ob der Dateiname von `path` eine Temp-Datei von `writeFileAtomic` ist (`.<name>.tmp-<pid>-<hex>`). */
export function isAtomicTemp(path: string): boolean {
  return /^\..+\.tmp-\d+-[0-9a-f]{8}$/.test(path.slice(path.lastIndexOf('/') + 1));
}

/**
 * Schreibt per Temp-Datei + `rename`. Ein Symlink bleibt erhalten, ersetzt wird sein Ziel; eine
 * bestehende Datei behält ihren Modus. Scheitert das Aufräumen, fliegt der ursprüngliche Fehler.
 */
export async function writeFileAtomic(abs: string, content: string | Uint8Array): Promise<void> {
  let target = abs;
  try {
    target = await realpath(abs);
  } catch {
    // Datei fehlt (noch): es gibt nichts aufzulösen.
  }
  const tmp = atomicTempPath(target);
  try {
    const existing = await stat(target).catch(() => undefined);
    await writeFile(tmp, content);
    if (existing?.isFile()) await chmod(tmp, existing.mode & 0o7777);
    await rename(tmp, target);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}
