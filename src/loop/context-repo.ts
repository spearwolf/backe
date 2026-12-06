/**
 * Das Repo des Kontexts für `backe loop start` (`backstube.md §2.3.1`): das Repo, mit dem `start`
 * Issues ohne Haupt-Repo verknüpft, samt dem, was Backlog und Host dafür noch fehlt
 * (`backstube.md §2.3.2`, Punkt 3). Liest nur; eingetragen wird in der Einrichtung (`setup.ts`).
 */
import { basename, dirname } from 'node:path';
import { expandPath, physicalPath } from '../context/paths.ts';
import type { ResolvedContext } from '../context/resolve.ts';
import { deriveRepoName, normalizeRepoUrl } from '../core/url.ts';
import { git } from '../git/exec.ts';
import { gitRemotes } from '../git/query.ts';
import type { BacklogSnapshot } from '../store/snapshot.ts';

export type ContextRepo = {
  name: string;
  canonical: string;
  defaultRef?: string;
  /** URL, mit der die Einrichtung das Repo registriert; fehlt bei einem registrierten Repo. */
  register?: string;
  /**
   * Lokaler Pfad eines Repos, dem Registrierung oder Pfad noch fehlt: der aus der User-Config,
   * sonst die Wurzel des Clones im aktuellen Verzeichnis.
   */
  path?: string;
  /** Die User-Config kennt keinen Pfad für das Repo; die Einrichtung trägt `path` ein. */
  locate: boolean;
};

/**
 * Wurzel des Clones, zu dem `cwd` gehört, physisch; in einem verlinkten Worktree die des Clones,
 * nicht die des Worktrees, denn der Worktree kann jederzeit verschwinden. `undefined` außerhalb
 * eines Arbeitsverzeichnisses.
 */
async function cloneRoot(cwd: string): Promise<string | undefined> {
  const r = await git(
    ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'],
    { cwd, okExitCodes: [128] },
  );
  const [top, common] = r.stdout.split('\n');
  if (r.exitCode === 128 || top === undefined || common === undefined) return undefined;
  return physicalPath(basename(common) === '.git' ? dirname(common) : top);
}

/** Kurzname des Branches, auf den die symbolische Ref `ref` zeigt; sonst `undefined`. */
async function branchOf(cwd: string, ref: string): Promise<string | undefined> {
  const r = await git(['symbolic-ref', '--short', '-q', ref], { cwd, okExitCodes: [1, 128] });
  return r.exitCode === 0 ? r.stdout.trim() : undefined;
}

/** Default-Branch von `remote`, wie der Clone ihn kennt, sonst der ausgecheckte Branch. */
async function defaultBranch(cwd: string, remote: string): Promise<string | undefined> {
  const head = await branchOf(cwd, `refs/remotes/${remote}/HEAD`);
  return head?.startsWith(`${remote}/`) ? head.slice(remote.length + 1) : branchOf(cwd, 'HEAD');
}

function canonicalOrUndefined(url: string): string | undefined {
  try {
    return normalizeRepoUrl(url);
  } catch {
    return undefined;
  }
}

/**
 * Das Repo des Kontexts von `ctx` (`backe.md §2.14`). Kennt der Kontext keins, weil kein Remote des
 * Clones in `cwd` registriert ist, ist es dieser Clone mit dem ersten Remote, der eine kanonische
 * URL hat; `register` sagt dann, dass die Einrichtung ihn erst registrieren muss. `undefined` mit
 * `"repo": null`, außerhalb eines Clones, in der Arbeitskopie des Backlogs und ohne solchen Remote.
 */
export async function findContextRepo(
  ctx: ResolvedContext,
  cwd: string,
  snapshot: BacklogSnapshot,
): Promise<ContextRepo | undefined> {
  const home = ctx.homes.home;
  const configured = (canonical: string): string | undefined => {
    const path = ctx.userConfig.repos?.[canonical];
    return path === undefined ? undefined : expandPath(path, { home, base: home });
  };
  const name = ctx.repo.value;
  if (name === null) return undefined;
  if (name !== undefined) {
    const entry = snapshot.repos.get(name)?.data;
    // Ohne Remote gibt es keinen Clone, den die Einrichtung finden oder eintragen könnte.
    if (entry?.url === undefined) return undefined;
    const canonical = normalizeRepoUrl(entry.url);
    const known = {
      name,
      canonical,
      ...(entry.default_ref ? { defaultRef: entry.default_ref } : {}),
    };
    // Nur ein Repo, das über den Remote des Clones gefunden wurde, liegt sicher in `cwd`.
    const here = ctx.repo.source.kind === 'remote' && configured(canonical) === undefined;
    const path = here ? await cloneRoot(cwd) : undefined;
    return path === undefined ? { ...known, locate: false } : { ...known, path, locate: true };
  }
  const root = await cloneRoot(cwd);
  const backlog = ctx.backlog.root;
  if (root === undefined || (backlog !== undefined && root === (await physicalPath(backlog)))) {
    return undefined;
  }
  for (const remote of await gitRemotes(cwd)) {
    const canonical = canonicalOrUndefined(remote.url);
    if (canonical === undefined) continue;
    const defaultRef = await defaultBranch(cwd, remote.name);
    const path = configured(canonical);
    return {
      name: deriveRepoName(canonical, new Set(snapshot.repos.keys())),
      canonical,
      ...(defaultRef === undefined ? {} : { defaultRef }),
      register: remote.url,
      path: path ?? root,
      locate: path === undefined,
    };
  }
  return undefined;
}
