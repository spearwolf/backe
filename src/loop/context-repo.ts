/**
 * Das Repo des Kontexts für `backe loop start` (`backstube.md §2.3.1`): das Repo, mit dem `start`
 * Issues ohne Haupt-Repo verknüpft, samt dem, was Backlog und Host dafür noch fehlt
 * (`backstube.md §2.3.2`, Punkt 3). Liest nur; eingetragen wird in der Einrichtung (`setup.ts`).
 */
import { physicalPath } from '../context/paths.ts';
import { repoBindings } from '../context/repo-bindings.ts';
import type { ResolvedContext } from '../context/resolve.ts';
import { deriveRepoName, normalizeRepoUrl } from '../core/url.ts';
import { cloneRoot, defaultBranch, gitRemotes } from '../git/query.ts';
import type { BacklogSnapshot } from '../store/snapshot.ts';

export type ContextRepo = {
  name: string;
  canonical: string;
  defaultRef?: string;
  /** URL, mit der die Einrichtung das Repo registriert; fehlt bei einem registrierten Repo. */
  register?: string;
  /**
   * Lokaler Pfad eines Repos, dem Registrierung oder Bindung noch fehlt: die Bindung seines Nicks,
   * sonst die Wurzel des Clones im aktuellen Verzeichnis.
   */
  path?: string;
  /** Das Repo ist im Backlog des Kontexts nicht gebunden; die Einrichtung bindet `path`. */
  locate: boolean;
};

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
  if (ctx.repo.value === null) return undefined;
  // Ein Kandidat ist noch nicht eingetragen; das übernimmt die Einrichtung wie bisher.
  const name = ctx.repo.isNew === true ? undefined : ctx.repo.value;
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
    const bindings = repoBindings(ctx.userConfig, ctx.homes, ctx.backlog.value);
    const here = ctx.repo.source.kind === 'remote' && !bindings.has(name);
    const path = here ? (await cloneRoot(cwd))?.root : undefined;
    return path === undefined ? { ...known, locate: false } : { ...known, path, locate: true };
  }
  const root = (await cloneRoot(cwd))?.root;
  const backlog = ctx.backlog.root;
  if (root === undefined || (backlog !== undefined && root === (await physicalPath(backlog)))) {
    return undefined;
  }
  for (const remote of await gitRemotes(cwd)) {
    const canonical = canonicalOrUndefined(remote.url);
    if (canonical === undefined) continue;
    const defaultRef = await defaultBranch(cwd, remote.name);
    const name = deriveRepoName(canonical, new Set(snapshot.repos.keys()));
    const path = repoBindings(ctx.userConfig, ctx.homes, ctx.backlog.value).get(name);
    return {
      name,
      canonical,
      ...(defaultRef === undefined ? {} : { defaultRef }),
      register: remote.url,
      path: path ?? root,
      locate: path === undefined,
    };
  }
  return undefined;
}
