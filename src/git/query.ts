import { realpath } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { compareCodeUnits } from '../core/compare.ts';
import { BackeError } from '../core/errors.ts';
import { git } from './exec.ts';
import { m } from './query.messages.ts';
import { type ConfigEntry, openRepo, parseConfig, readIfExists } from './store/profile.ts';
import { listRefs } from './store/refs.ts';

/** Physischer Pfad der Wurzel des Arbeitsverzeichnisses, `undefined` außerhalb eines Repos. */
export async function gitToplevel(cwd: string): Promise<string | undefined> {
  const r = await git(['rev-parse', '--show-toplevel'], { cwd, okExitCodes: [128] });
  if (r.exitCode === 128) {
    if (r.stderr.includes('not a git repository')) return undefined;
    throw new BackeError('unexpected', m.revParseFailed(r.stderr.trim()), {
      details: { cwd, stderr: r.stderr },
    });
  }
  return r.stdout.replace(/\n$/, '');
}

/**
 * Toplevel und Clone-Wurzel von `cwd`, physisch, aus einem einzigen `rev-parse` (repos.md §2.5):
 * Die Wurzel ist das Elternverzeichnis des gemeinsamen Git-Verzeichnisses, wenn es `.git` heißt;
 * endet es auf `.git` (Bare-Repo), das Git-Verzeichnis selbst; sonst das Toplevel. In einem
 * verlinkten Worktree ist sie so die des Haupt-Clones. `undefined` außerhalb eines
 * Arbeitsverzeichnisses.
 */
export async function cloneRoot(cwd: string): Promise<{ top: string; root: string } | undefined> {
  const r = await git(
    ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'],
    { cwd, okExitCodes: [128] },
  );
  if (r.exitCode === 128) {
    if (/not a git repository|must be run in a work tree/.test(r.stderr)) return undefined;
    throw new BackeError('unexpected', m.revParseFailed(r.stderr.trim()), {
      details: { cwd, stderr: r.stderr },
    });
  }
  const [top = '', common = ''] = r.stdout.split('\n');
  const name = basename(common);
  const root = name === '.git' ? dirname(common) : name.endsWith('.git') ? common : top;
  return { top, root: await realpath(root) };
}

/** Alle Remotes mit URL; `origin` zuerst, danach nach Name. */
export async function gitRemotes(cwd: string): Promise<{ name: string; url: string }[]> {
  const r = await git(['config', '--get-regexp', '^remote\\..*\\.url$'], { cwd, okExitCodes: [1] });
  const remotes: { name: string; url: string }[] = [];
  for (const line of r.stdout.split('\n')) {
    const m = /^remote\.(.+)\.url (.*)$/.exec(line);
    if (m?.[1] !== undefined && m[2] !== undefined) remotes.push({ name: m[1], url: m[2] });
  }
  const rank = (name: string): number => (name === 'origin' ? 0 : 1);
  return remotes.sort((a, b) => rank(a.name) - rank(b.name) || compareCodeUnits(a.name, b.name));
}

/**
 * Einträge der Config des Repos selbst (`$GIT_DIR/config`, was `git config --local` liest), wenn
 * der Store das Repo bedient (backe.md §2.26); sonst `undefined`, und git muss gefragt werden.
 */
export function localConfig(wc: string): ConfigEntry[] | undefined {
  const profile = openRepo(wc);
  const text = profile && readIfExists(join(profile.commonDir, 'config'));
  return text === undefined ? undefined : parseConfig(text);
}

/** Wie `git config --get`: der letzte Eintrag gewinnt. */
export function lastEntry(
  entries: readonly ConfigEntry[],
  section: string,
  subsection: string | undefined,
  key: string,
): ConfigEntry | undefined {
  return entries.findLast(
    (e) => e.section === section && e.subsection === subsection && e.key === key,
  );
}

/** URL des Git-Remotes `name`; `undefined`, wenn es ihn nicht gibt. */
export async function remoteUrl(cwd: string, name: string): Promise<string | undefined> {
  // Ein Wert aus der Repo-Config überstimmt global und system; fehlt er dort, steht er ohne `=`
  // oder könnte eine Worktree-Config ihn überstimmen, entscheidet git über alle Ebenen.
  const entries = localConfig(cwd);
  if (
    entries !== undefined &&
    lastEntry(entries, 'extensions', undefined, 'worktreeconfig') === undefined
  ) {
    const url = lastEntry(entries, 'remote', name, 'url')?.value;
    if (url !== undefined) return url;
  }
  const r = await git(['config', '--get', `remote.${name}.url`], { cwd, okExitCodes: [1] });
  return r.exitCode === 1 ? undefined : r.stdout.replace(/\n$/, '');
}

/**
 * Lokale Branches mit Commits, die in keinem Remote-Tracking-Ref stehen (`git rev-list --branches
 * --not --remotes` ist nicht leer), nach Name sortiert. Ohne Remotes zählt jeder Branch mit Commits.
 */
export async function branchesWithUnpushed(cwd: string): Promise<string[]> {
  const profile = openRepo(cwd);
  // `lstrip=2` statt `short`: Bei einem gleichnamigen Tag macht `short` aus `x` ein `heads/x`.
  const names =
    profile === undefined
      ? (await git(['for-each-ref', '--format=%(refname:lstrip=2)', 'refs/heads/'], { cwd })).stdout
          .split('\n')
          .filter((n) => n !== '')
      : [...listRefs(profile, 'refs/heads/').keys()].map((n) => n.slice('refs/heads/'.length));
  const out: string[] = [];
  for (const name of names.sort()) {
    const r = await git(['rev-list', '--count', `refs/heads/${name}`, '--not', '--remotes', '--'], {
      cwd,
    });
    if (Number(r.stdout.trim()) > 0) out.push(name);
  }
  return out;
}

/** Git-Dir (`HEAD`) und Common-Dir (Refs, `packed-refs`), absolut; bei einem Worktree verschieden. */
export async function gitDirs(root: string): Promise<{ gitDir: string; commonDir: string }> {
  // Bedient der Store das Repo, stehen beide in seinem Profil (backe.md §2.26); physisch wie bei
  // `--path-format=absolute`.
  const profile = openRepo(resolve(root));
  if (profile !== undefined) {
    const [gitDir, commonDir] = await Promise.all([
      realpath(profile.gitDir),
      realpath(profile.commonDir),
    ]);
    return { gitDir, commonDir };
  }
  const { stdout } = await git(
    ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'],
    { cwd: root },
  );
  const [gitDir = '', commonDir = ''] = stdout.split('\n');
  return { gitDir, commonDir };
}
