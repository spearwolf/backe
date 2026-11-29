import { mkdir, realpath } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { BackeError } from '../core/errors.ts';
import { normalizeRepoUrl } from '../core/url.ts';
import { git } from '../git/exec.ts';
import { gitRemotes } from '../git/query.ts';
import { m } from './worktree.messages.ts';

/** Basis eines neuen Issue-Branches; `remote` ist gesetzt, wenn `ref` aus einem Fetch stammt. */
export type Base = { ref: string; remote?: string };

/** Normalisiert, ohne an einer unlesbaren Remote-URL zu scheitern: die passt dann eben nicht. */
function tryNormalize(url: string): string | undefined {
  try {
    return normalizeRepoUrl(url);
  } catch {
    return undefined;
  }
}

/**
 * Basis für den Worktree (backstube.md §2.5.3): mit einem Remote, dessen URL zum Repo passt, der
 * frisch geholte Remote-Stand des Ziel-Branches; sonst der lokale Branch. Mehrere passende Remotes:
 * `origin`, sonst der erste in der Reihenfolge von `gitRemotes`. Der lokale Branch des Menschen
 * wird nie bewegt, ausgecheckt oder beliefert: gefetcht wird nur nach `refs/remotes/<remote>/…`.
 */
export async function resolveBase(
  clone: string,
  repo: { canonical: string; defaultRef: string },
): Promise<Base> {
  const wanted = tryNormalize(repo.canonical) ?? repo.canonical;
  const matching = (await gitRemotes(clone)).filter((r) => tryNormalize(r.url) === wanted);
  const remote = matching.find((r) => r.name === 'origin') ?? matching[0];
  if (remote === undefined) return { ref: `refs/heads/${repo.defaultRef}` };
  await git(['fetch', remote.name, repo.defaultRef], { cwd: clone });
  return { ref: `refs/remotes/${remote.name}/${repo.defaultRef}`, remote: remote.name };
}

/** Pfade und Branches der bei `clone` registrierten Worktrees (`git worktree list --porcelain`). */
async function registeredWorktrees(clone: string): Promise<{ path: string; branch?: string }[]> {
  const { stdout } = await git(['worktree', 'list', '--porcelain'], { cwd: clone });
  const out: { path: string; branch?: string }[] = [];
  for (const line of stdout.split('\n')) {
    if (line.startsWith('worktree ')) out.push({ path: line.slice('worktree '.length) });
    else if (line.startsWith('branch ')) {
      const current = out.at(-1);
      if (current) current.branch = line.slice('branch '.length);
    }
  }
  return out;
}

/** Realpath von `path`, oder `undefined`, wenn es nicht existiert. */
async function realOrUndefined(path: string): Promise<string | undefined> {
  try {
    return await realpath(path);
  } catch {
    return undefined;
  }
}

async function branchExists(clone: string, branch: string): Promise<boolean> {
  const r = await git(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], {
    cwd: clone,
    okExitCodes: [1],
  });
  return r.exitCode === 0;
}

/**
 * Legt den Worktree für `branch` bei `path` an oder erkennt ihn wieder. Existiert der Branch
 * schon, wird er ausgecheckt und `base` ignoriert; sonst zweigt der Branch (ohne Tracking) von
 * `base.ref` ab. Ein Pfad, der nicht der Worktree dieses Branches ist, ist ein Fehler.
 */
export async function ensureWorktree(input: {
  clone: string;
  path: string;
  branch: string;
  base: Base;
}): Promise<{ created: boolean }> {
  const { clone, branch, base } = input;
  const path = resolve(input.path);
  const real = await realOrUndefined(path);
  if (real !== undefined) {
    for (const wt of await registeredWorktrees(clone)) {
      if (wt.branch === `refs/heads/${branch}` && (await realOrUndefined(wt.path)) === real) {
        return { created: false };
      }
    }
    throw new BackeError('unexpected', m.pathOccupied(path, branch));
  }
  await mkdir(dirname(path), { recursive: true });
  // Die Registrierung eines gelöschten Verzeichnisses würde den Branch sonst blockieren.
  await git(['worktree', 'prune'], { cwd: clone });
  if (await branchExists(clone, branch)) {
    await git(['worktree', 'add', path, branch], { cwd: clone });
  } else {
    await git(['worktree', 'add', '--no-track', '-b', branch, path, base.ref], { cwd: clone });
  }
  return { created: true };
}

/**
 * Entfernt den Worktree samt Änderungen, räumt die Registrierung auf und löscht, wenn `branch`
 * gesetzt ist, den Branch. Ein schon fehlender Worktree oder Branch ist kein Fehler.
 */
export async function removeWorktree(input: {
  clone: string;
  path: string;
  branch?: string;
}): Promise<void> {
  const { clone, branch } = input;
  const path = resolve(input.path);
  // Exit 128: kein registrierter Worktree an diesem Pfad; verwaiste Einträge räumt prune ab.
  await git(['worktree', 'remove', '--force', path], { cwd: clone, okExitCodes: [128] });
  await git(['worktree', 'prune'], { cwd: clone });
  if (branch !== undefined && (await branchExists(clone, branch))) {
    await git(['branch', '-D', branch], { cwd: clone });
  }
}
