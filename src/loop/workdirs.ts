/**
 * Arbeitsverzeichnisse der Sessions nach `backstube.md §2.5.3`: Haupt-Repo und Modus aus Issue
 * und Workflow, der Worktree samt Branch `backstube/<id>` und Link am Issue, `backstube.dir`, die
 * lokalen Dateien und die zusätzlichen Verzeichnisse. Ein Hindernis ist ein `Hold`; was ein
 * späterer Tick beheben kann (etwa ein gescheiterter Fetch), wirft.
 */

import { constants, type Stats } from 'node:fs';
import { copyFile, mkdir, readdir, realpath, rm, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize, sep } from 'node:path';
import { expandPath, type Homes } from '../context/paths.ts';
import type { ResolvedContext } from '../context/resolve.ts';
import { BackeError } from '../core/errors.ts';
import { parseRepoRef } from '../core/names.ts';
import type { Issue } from '../core/schemas.ts';
import { linkIssue } from '../services/issues.ts';
import { openSnapshot } from '../services/read.ts';
import { locateRepo, noLocalPath } from '../services/repo-local.ts';
import { backlogLineOf } from './backlog-line.ts';
import type { LoopConfig, WorkflowDef } from './config.ts';
import { isMissing } from './fs-errors.ts';
import type { LoopPaths } from './paths.ts';
import { repoObstacle } from './preview.ts';
import { m } from './workdirs.messages.ts';
import { type Hold, type HoldReason, mainRepoRef } from './workflows.ts';
import {
  branchExists,
  type DeletedBranch,
  ensureWorktree,
  issueBranches,
  removeWorktree,
  resolveBase,
} from './worktree.ts';

/** Ein Branch, den `cleanup` gelöscht hat: Repo, Name und der Commit, auf dem er stand. */
export type CleanedBranch = { repo: string } & DeletedBranch;

/** Was eine Session zum Start braucht; `repo` ist der Name des Haupt-Repos, sofern es eines gibt. */
export type Prepared = { cwd: string; addDirs: string[]; repo?: string };

export interface Workdirs {
  prepare(input: { issue: Issue; workflow: WorkflowDef }): Promise<Prepared | Hold>;
  /**
   * Entfernt die Worktrees des Issues in jedem Repo, in dem es einen gibt, samt Branch (außer mit
   * `keepBranch`), und sein Scratch-Verzeichnis. Was fehlt, ist kein Fehler. Liefert die
   * gelöschten Branches samt Commit, damit das Journal sie wiederherstellbar festhält.
   */
  cleanup(issueId: string, opts?: { keepBranch: boolean }): Promise<CleanedBranch[]>;
  /**
   * Spuren für den Reaper (`backstube.md §2.9.4`): `dirs` sind die IDs mit Scratch-Verzeichnis
   * oder Worktree-Verzeichnis unter einer Worktree-Wurzel, `branches` die mit Branch
   * `backstube/<id>` im Clone eines Repos aus `cfg.repos` oder eines mit Worktree-Verzeichnis.
   */
  traces(): Promise<{ dirs: Set<string>; branches: Set<string> }>;
}

/** `homes` expandiert die Worktree-Wurzeln, ohne einen Kontext aufzulösen. */
export type WorkdirDeps = {
  paths: LoopPaths;
  homes: Homes;
  cfg: LoopConfig;
  as(role: string): Promise<ResolvedContext>;
};

/** Was die Pfade der Worktrees brauchen. */
export type WorktreeDeps = Pick<WorkdirDeps, 'paths' | 'homes' | 'cfg'>;

type Located = Awaited<ReturnType<typeof locateRepo>>;

/**
 * Verzeichnisname des Merge-Worktrees unter `<worktrees>/<repo>/` (`backstube.md §2.6.2`). Issue-IDs
 * beginnen nie mit einem Unterstrich; `traces()` und `cleanup` übergehen das Verzeichnis.
 */
export const MERGE_DIR = '_merge';

export const issueBranch = (id: string): string => `backstube/${id}`;

/**
 * Wurzel der Worktrees eines Repos: `repos.<name>.worktrees`, sonst `cfg.worktrees`, sonst
 * `<loop>/worktrees`. `~` und relative Pfade werden gegen das Verzeichnis der Config aufgelöst.
 */
export function worktreeRoot(deps: WorktreeDeps, repo: string): string {
  const configured = deps.cfg.repos[repo]?.worktrees ?? deps.cfg.worktrees;
  return configured === undefined || configured === null
    ? deps.paths.worktrees
    : expandPath(configured, { home: deps.homes.home, base: deps.paths.dir });
}

export const worktreePath = (deps: WorktreeDeps, repo: string, id: string): string =>
  join(worktreeRoot(deps, repo), repo, id);

/** `local_files` und `add_dirs` eines Repos; ohne Eintrag in `cfg.repos` keine. */
function repoSettings(
  deps: WorkdirDeps,
  repo: string,
): { local_files: string[]; add_dirs: string[] } {
  return deps.cfg.repos[repo] ?? { local_files: [], add_dirs: [] };
}

/** Namen der Repos des Issues; `repos` ist im Schema geprüft (`parseRepoRef`). */
const repoNames = (issue: Issue | undefined): string[] =>
  (issue?.repos ?? []).map((entry) => parseRepoRef(entry).name);

/** Name aus einem Verweis `name[@ref]` (`backstube.repo` ist ungeprüft); ein ungültiger hat keinen. */
function repoName(ref: string): string | undefined {
  try {
    return parseRepoRef(ref).name;
  } catch (error) {
    if (!(error instanceof BackeError)) throw error;
    return undefined;
  }
}

/** `locateRepo`, ohne brauchbaren lokalen Pfad `undefined`. */
async function located(ctx: ResolvedContext, name: string): Promise<Located | undefined> {
  try {
    return await locateRepo(ctx, name);
  } catch (error) {
    if (noLocalPath(error)) return undefined;
    throw error;
  }
}

/** Code eines Dateisystemfehlers, ohne Code dessen Meldung (auch für den Reaper). */
export function errnoText(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code !== undefined) return code;
  return error instanceof Error ? error.message : String(error);
}

/** Ein unerwarteter Dateisystemfehler als `unexpected`, damit der Tick weiterläuft. */
function fsFailure(path: string, error: unknown): BackeError {
  return new BackeError('unexpected', `${path}: ${errnoText(error)}`);
}

/** Bleibt ein relativer Pfad in seinem Wurzelverzeichnis (rein lexikalisch)? */
function inside(rel: string): boolean {
  if (isAbsolute(rel)) return false;
  const n = normalize(rel);
  return n !== '..' && !n.startsWith(`..${sep}`);
}

/** `stat`, fehlend `undefined`; jeder andere Fehler ist `unexpected` und hält den Tick nicht an. */
async function statOf(path: string): Promise<Stats | undefined> {
  try {
    return await stat(path);
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw fsFailure(path, error);
  }
}

export const isDirectory = async (path: string) => (await statOf(path))?.isDirectory() === true;
const isFile = async (path: string) => (await statOf(path))?.isFile() === true;

/** Namen der Verzeichnisse in `dir`; fehlt es, keine. */
async function subdirs(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir, { withFileTypes: true }))
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch (error) {
    if (isMissing(error)) return [];
    throw fsFailure(dir, error);
  }
}

/** Die Wurzeln aller Worktrees: global und je Repo aus `cfg.repos`. */
function worktreeRoots(deps: WorkdirDeps): string[] {
  const roots = new Set([worktreeRoot(deps, '')]);
  for (const name of Object.keys(deps.cfg.repos)) roots.add(worktreeRoot(deps, name));
  return [...roots];
}

/**
 * Repos mit Verzeichnissen unter ihrer Worktree-Wurzel, je Repo die Namen darin. Ein Verzeichnis
 * unter einer Wurzel, die nicht die seines Repos ist, gehört nicht der Backstube.
 */
async function worktreeDirs(deps: WorkdirDeps): Promise<Map<string, string[]>> {
  const found = new Map<string, string[]>();
  for (const root of worktreeRoots(deps)) {
    for (const name of await subdirs(root)) {
      if (worktreeRoot(deps, name) !== root) continue;
      found.set(
        name,
        (await subdirs(join(root, name))).filter((d) => d !== MERGE_DIR),
      );
    }
  }
  return found;
}

/** `realpath` des tiefsten vorhandenen Vorfahren von `path` (oder von `path` selbst). */
async function realAncestor(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    const parent = dirname(path);
    if (!isMissing(error) || parent === path) throw fsFailure(path, error);
    return realAncestor(parent);
  }
}

/**
 * Liegt `path` auch über Symlinks hinweg in `root`? Geprüft wird der tiefste vorhandene Vorfahr:
 * Was danach erst entsteht, entsteht dort. Ein Symlink, den eine Session oder ein Commit auf ein
 * Verzeichnis außerhalb setzt, führt so nie hinaus.
 */
async function realInside(root: string, path: string): Promise<boolean> {
  const realRoot = await realAncestor(root);
  const real = await realAncestor(path);
  return real === realRoot || real.startsWith(`${realRoot}${sep}`);
}

/** Hold für einen `local_files`-Eintrag, der aus dem Worktree hinausführt. */
const outside = (repo: string, file: string): Hold => ({
  hold: { code: 'local_file_outside', detail: { repo, file } },
});

/**
 * Kopiert `files` aus dem Clone in den Worktree, jedes Mal frisch: Die alte Kopie fällt vorher
 * weg, auch wenn die Session sie durch einen Symlink oder ein Verzeichnis ersetzt hat; so schreibt
 * `copyFile` nie durch einen Link in eine fremde Datei. Führt ein Elternverzeichnis über einen
 * Symlink aus dem Worktree hinaus (etwa auf den Clone des Menschen), wird nichts angefasst, und
 * das Ergebnis ist ein Hold. Was im Clone fehlt oder keine Datei ist, entfällt.
 */
async function copyLocalFiles(
  repo: string,
  clone: string,
  worktree: string,
  files: string[],
): Promise<Hold | undefined> {
  for (const rel of files) {
    const from = join(clone, rel);
    const to = join(worktree, rel);
    if (!(await isFile(from))) continue;
    const failed = (error: unknown) =>
      new BackeError('unexpected', m.copyFailed(rel, (error as Error).message));
    // Vor dem Anlegen und noch einmal danach: Dazwischen kann eine Session einen Link gesetzt
    // haben. `COPYFILE_EXCL` schreibt nie in etwas, das nach dem `rm` dort neu entstand.
    if (!(await realInside(worktree, dirname(to)))) return outside(repo, rel);
    await rm(to, { recursive: true, force: true }).catch((e: unknown) => Promise.reject(failed(e)));
    await mkdir(dirname(to), { recursive: true }).catch((e: unknown) => Promise.reject(failed(e)));
    if (!(await realInside(worktree, dirname(to)))) return outside(repo, rel);
    await copyFile(from, to, constants.COPYFILE_EXCL).catch((e: unknown) =>
      Promise.reject(failed(e)),
    );
  }
  return undefined;
}

/**
 * Zusätzliche Verzeichnisse (`backstube.md §2.5.3`, Punkt 6): die Clones der übrigen Repos des
 * Issues (ohne lokalen Pfad fehlt eines nur) und `repos.<haupt>.add_dirs`, gegen den Clone des
 * Haupt-Repos expandiert; ohne Dubletten.
 */
async function extraDirs(
  deps: WorkdirDeps,
  ctx: ResolvedContext,
  issue: Issue,
  main: Located,
): Promise<string[]> {
  const dirs: string[] = [];
  for (const name of new Set(repoNames(issue).filter((n) => n !== main.name))) {
    const repo = await located(ctx, name);
    if (repo !== undefined) dirs.push(repo.path);
  }
  for (const dir of repoSettings(deps, main.name).add_dirs) {
    dirs.push(expandPath(dir, { home: ctx.homes.home, base: main.path }));
  }
  return [...new Set(dirs)];
}

/**
 * Lexikalische Prüfungen vor jedem Seiteneffekt: `backstube.dir` (nicht im Modus `scratch`, der es
 * nicht nutzt) und `local_files` (nur im Modus `worktree`, der sie kopiert).
 */
function pathHold(deps: WorkdirDeps, issue: Issue, repo: string, mode: string): Hold | undefined {
  if (mode === 'scratch') return undefined;
  const dir = issue.props?.['backstube.dir'];
  if (typeof dir === 'string' && !inside(dir)) {
    return { hold: { code: 'dir_outside', detail: { repo, dir } } };
  }
  if (mode !== 'worktree') return undefined;
  for (const file of repoSettings(deps, repo).local_files) {
    if (!inside(file)) return { hold: { code: 'local_file_outside', detail: { repo, file } } };
  }
  return undefined;
}

/** Das Arbeitsverzeichnis in `root`, mit `backstube.dir` dessen Unterverzeichnis. */
async function within(root: string, issue: Issue, repo: string): Promise<string | Hold> {
  const dir = issue.props?.['backstube.dir'];
  if (typeof dir !== 'string') return root;
  const cwd = join(root, dir);
  if (!(await isDirectory(cwd))) return { hold: { code: 'dir_missing', detail: { repo, dir } } };
  // Ein eingecheckter Symlink als `dir` führt sonst aus dem Repo hinaus.
  if (!(await realInside(root, cwd)))
    return { hold: { code: 'dir_outside', detail: { repo, dir } } };
  return cwd;
}

export function loopWorkdirs(deps: WorkdirDeps): Workdirs {
  async function scratch(id: string): Promise<string> {
    const cwd = join(deps.paths.scratch, id);
    await mkdir(cwd, { recursive: true });
    return cwd;
  }

  /**
   * Modus `worktree`: Branch `backstube/<id>` vom Ziel-Branch, beim ersten Mal frisch gefetcht;
   * steht der Branch schon, ohne Fetch. Der Link am Issue entsteht, sobald er fehlt, und nur dann.
   */
  async function worktree(
    ctx: ResolvedContext,
    issue: Issue,
    main: Located,
  ): Promise<string | Hold> {
    const id = issue.id as string;
    if (main.defaultRef === undefined) {
      return { hold: { code: 'target_missing', detail: { repo: main.name } } };
    }
    const path = worktreePath(deps, main.name, id);
    const branch = issueBranch(id);
    // Ein Fetch-Fehler wirft: kein Hindernis am Issue, der nächste Tick versucht es neu.
    const base = (await branchExists(main.path, branch))
      ? { ref: `refs/heads/${branch}` }
      : await resolveBase(main.path, { canonical: main.canonical, defaultRef: main.defaultRef });
    try {
      await ensureWorktree({ clone: main.path, path, branch, base });
    } catch (error) {
      if (!(error instanceof BackeError)) throw error;
      const reason: HoldReason = {
        code: 'worktree_failed',
        detail: { repo: main.name, message: backlogLineOf(error) },
      };
      return { hold: reason };
    }
    const link = `${main.name}@${branch}`;
    if (!(issue.repos ?? []).includes(link)) await linkIssue(ctx, id, link);
    const copied = await copyLocalFiles(
      main.name,
      main.path,
      path,
      repoSettings(deps, main.name).local_files,
    );
    return copied ?? path;
  }

  return {
    async prepare({ issue, workflow }) {
      const id = issue.id as string;
      const ctx = await deps.as('backstube');
      const ref = workflow.repo === 'none' ? undefined : mainRepoRef(issue);
      const name = ref === undefined ? undefined : repoName(ref);
      const main = name === undefined ? undefined : await located(ctx, name);
      const local = new Map(main === undefined ? [] : [[main.name, main]]);
      // Nur ohne lokalen Pfad gebraucht: die `url` für den Hinweis des Hindernisses.
      const known =
        name !== undefined && main === undefined
          ? (await openSnapshot(ctx)).snapshot.repos
          : undefined;
      const urlOf = (repo: string) => known?.get(repo)?.data.url;
      const obstacle = repoObstacle(issue, workflow, deps.cfg, local, urlOf);
      if (obstacle !== undefined) return { hold: obstacle };
      // Ohne Hindernis fehlt das Haupt-Repo nur, wenn das Issue keines hat oder braucht.
      if (main === undefined) return { cwd: await scratch(id), addDirs: [] };
      const held = pathHold(deps, issue, main.name, workflow.cwd);
      if (held !== undefined) return held;
      const addDirs = await extraDirs(deps, ctx, issue, main);
      if (workflow.cwd === 'scratch') {
        return { cwd: await scratch(id), addDirs: [main.path, ...addDirs], repo: main.name };
      }
      const root = workflow.cwd === 'repo' ? main.path : await worktree(ctx, issue, main);
      if (typeof root !== 'string') return root;
      const cwd = await within(root, issue, main.name);
      if (typeof cwd !== 'string') return cwd;
      return { cwd, addDirs, repo: main.name };
    },

    async cleanup(issueId, opts = { keepBranch: false }) {
      const ctx = await deps.as('backstube');
      const names = new Set<string>();
      for (const [name, ids] of await worktreeDirs(deps))
        if (ids.includes(issueId)) names.add(name);
      // Ein schon entfernter Worktree kann noch seinen Branch haben; das Issue nennt das Repo.
      const { snapshot } = await openSnapshot(ctx);
      for (const name of repoNames(snapshot.issues.get(issueId)?.data)) names.add(name);
      const branch = issueBranch(issueId);
      const deleted: CleanedBranch[] = [];
      for (const name of names) {
        const repo = await located(ctx, name);
        if (repo === undefined) continue;
        const path = worktreePath(deps, name, issueId);
        // Nur wo es etwas gibt: Die übrigen Repos des Issues sind Clones des Menschen.
        const dropBranch = !opts.keepBranch && (await branchExists(repo.path, branch));
        if (!(await isDirectory(path)) && !dropBranch) continue;
        const gone = await removeWorktree({
          clone: repo.path,
          path,
          ...(dropBranch ? { branch } : {}),
        });
        if (gone !== undefined) deleted.push({ repo: name, ...gone });
      }
      await rm(join(deps.paths.scratch, issueId), { recursive: true, force: true });
      return deleted;
    },

    async traces() {
      const dirs = new Set(await subdirs(deps.paths.scratch));
      const repos = new Set(Object.keys(deps.cfg.repos));
      for (const [name, ids] of await worktreeDirs(deps)) {
        repos.add(name);
        for (const id of ids) dirs.add(id);
      }
      const branches = new Set<string>();
      // Den Kontext erst, wenn es ein Repo nachzusehen gibt.
      if (repos.size === 0) return { dirs, branches };
      const ctx = await deps.as('backstube');
      for (const name of repos) {
        const repo = await located(ctx, name);
        if (repo === undefined) continue;
        for (const id of await issueBranches(repo.path)) branches.add(id);
      }
      return { dirs, branches };
    },
  };
}
