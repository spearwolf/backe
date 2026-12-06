import { mkdir, realpath } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { BackeError } from '../core/errors.ts';
import { normalizeRepoUrl } from '../core/url.ts';
import { git } from '../git/exec.ts';
import { gitRemotes } from '../git/query.ts';
import { FETCH_TIMEOUT_MS } from '../services/sync.ts';
import { m } from './worktree.messages.ts';

/**
 * Basis eines neuen Issue-Branches: der volle Ref, von dem er abzweigt. `remote` nennt den Remote,
 * von dem der Ref frisch geholt wurde; ohne passenden Remote fehlt er (backstube.md §2.6.3 Schritt 4).
 */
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
 * Der Remote des Clones, dessen URL zum Repo passt: bei mehreren `origin`, sonst der erste in der
 * Reihenfolge von `gitRemotes`; `undefined` ohne passenden. Ein Project-Repo ohne `url`
 * (repos.md §2.4) hat keinen passenden Remote und arbeitet wie ein Clone ohne Remote.
 */
export async function matchingRemote(
  clone: string,
  canonical: string | undefined,
): Promise<string | undefined> {
  if (canonical === undefined) return undefined;
  const wanted = tryNormalize(canonical) ?? canonical;
  const matching = (await gitRemotes(clone)).filter((r) => tryNormalize(r.url) === wanted);
  return (matching.find((r) => r.name === 'origin') ?? matching[0])?.name;
}

/**
 * Basis für den Worktree (backstube.md §2.5.3): mit einem Remote, dessen URL zum Repo passt, der
 * frisch geholte Remote-Stand des Ziel-Branches; sonst der lokale Branch. Mehrere passende Remotes:
 * `origin`, sonst der erste in der Reihenfolge von `gitRemotes`. Der lokale Branch des Menschen
 * wird nie bewegt, ausgecheckt oder beliefert: gefetcht wird nur nach `refs/remotes/<remote>/…`.
 */
export async function resolveBase(
  clone: string,
  repo: { canonical?: string | undefined; defaultRef: string },
): Promise<Base> {
  const remote = await matchingRemote(clone, repo.canonical);
  if (remote === undefined) return { ref: `refs/heads/${repo.defaultRef}` };
  const ref = `refs/remotes/${remote}/${repo.defaultRef}`;
  // Explizite Refspec statt der konfigurierten: ein verengtes oder fehlendes `remote.<name>.fetch`
  // ließe die Basis sonst veraltet stehen.
  // Mit Frist wie der Sync: Ein Remote, der nicht antwortet, hielte sonst einen Merge-Job ewig auf
  // `running` und den Semaphor belegt (`backstube.md §2.6.3`, Schritt 1).
  await git(['fetch', remote, `+refs/heads/${repo.defaultRef}:${ref}`], {
    cwd: clone,
    timeoutMs: FETCH_TIMEOUT_MS,
  });
  return { ref, remote };
}

/** Pfade und Branches der bei `clone` registrierten Worktrees (`git worktree list --porcelain`). */
export async function registeredWorktrees(
  clone: string,
): Promise<{ path: string; branch?: string }[]> {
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

/** Gibt es den lokalen Branch `branch` im Clone? */
export async function branchExists(clone: string, branch: string): Promise<boolean> {
  const r = await git(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], {
    cwd: clone,
    okExitCodes: [1],
  });
  return r.exitCode === 0;
}

/**
 * Issue-IDs der lokalen Branches `backstube/<id>` im Clone; Sprint-Branches
 * (`backstube/sprint/<slug>`, `backstube.md §2.6.1`) tragen einen weiteren Schrägstrich und zählen
 * nicht.
 */
export async function issueBranches(clone: string): Promise<string[]> {
  const { stdout } = await git(
    ['for-each-ref', '--format=%(refname:strip=3)', 'refs/heads/backstube/'],
    { cwd: clone },
  );
  return stdout.split('\n').filter((id) => id !== '' && !id.includes('/'));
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
}): Promise<void> {
  const { clone, branch, base } = input;
  const path = resolve(input.path);
  const real = await realOrUndefined(path);
  if (real !== undefined) {
    for (const wt of await registeredWorktrees(clone)) {
      if (wt.branch === `refs/heads/${branch}` && (await realOrUndefined(wt.path)) === real) {
        return;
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
}

/** Ein gelöschter Branch und der Commit, auf dem er stand: Damit lässt er sich wiederherstellen. */
export type DeletedBranch = { branch: string; sha: string };

/**
 * Entfernt den Worktree samt Änderungen, räumt die Registrierung auf und löscht, wenn `branch`
 * gesetzt ist, den Branch. Ein schon fehlender Worktree oder Branch ist kein Fehler. Liefert den
 * gelöschten Branch samt Commit, sonst `undefined`.
 */
export async function removeWorktree(input: {
  clone: string;
  path: string;
  branch?: string;
}): Promise<DeletedBranch | undefined> {
  const { clone, branch } = input;
  const path = resolve(input.path);
  const isRegistered = async (): Promise<boolean> => {
    const real = await realOrUndefined(path);
    for (const wt of await registeredWorktrees(clone)) {
      if (wt.path === path || (real !== undefined && (await realOrUndefined(wt.path)) === real)) {
        return true;
      }
    }
    return false;
  };
  // Nur ein nicht registrierter Pfad ist "schon weg"; jeder andere Fehler von `remove` zählt.
  // Doppeltes `--force`: auch ein Lock, den eine abgestürzte Session hinterließ, hält nicht auf.
  // Fehlt das Verzeichnis, räumt `prune` die verwaiste Registrierung ab.
  if ((await isRegistered()) && (await realOrUndefined(path)) !== undefined) {
    await git(['worktree', 'remove', '--force', '--force', path], { cwd: clone });
  }
  await git(['worktree', 'prune'], { cwd: clone });
  if (await isRegistered()) throw new BackeError('unexpected', m.stillRegistered(path));
  if (branch === undefined || !(await branchExists(clone, branch))) return undefined;
  const { stdout } = await git(['rev-parse', '--verify', `refs/heads/${branch}^{commit}`], {
    cwd: clone,
  });
  await git(['branch', '-D', branch], { cwd: clone });
  return { branch, sha: stdout.trim() };
}
