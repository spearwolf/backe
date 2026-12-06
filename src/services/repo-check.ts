/**
 * `repo check` (backe.md §2.11, Bindungen repos.md §2.7): lokale Prüfung, mit `remote` Erreichbarkeit,
 * Refs und GitHub-Status.
 */
import { execFile } from 'node:child_process';
import { mkdir, readFile, realpath, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { type Env, findOnPath } from '../context/paths.ts';
import { repoBindings } from '../context/repo-bindings.ts';
import type { ResolvedContext } from '../context/resolve.ts';
import { compareCodeUnits } from '../core/compare.ts';
import { BackeError, isSystemError } from '../core/errors.ts';
import { isGitArg, isGitRef, parseRepoRef } from '../core/names.ts';
import { normalizeRepoUrl } from '../core/url.ts';
import { git, transportEnv } from '../git/exec.ts';
import { cloneRoot } from '../git/query.ts';
import type { Notice } from '../ops/notice.ts';
import { isMissing, writeFileAtomic } from '../store/files.ts';
import { parseEntityFile } from '../store/frontmatter.ts';
import type { Problem } from '../store/snapshot.ts';
import { openSnapshot } from './read.ts';
import { m } from './repo-check.messages.ts';
import { m as repoLocalMessages } from './repo-local.messages.ts';

export type RepoFinding = {
  level: 'error' | 'warning' | 'info';
  kind: 'local' | 'ref' | 'network' | 'github';
  message: string;
};

export type RepoCheck = {
  name: string;
  url?: string;
  canonical?: string;
  findings: RepoFinding[];
  github?: { visibility: string; archived: boolean };
  /** Zeitstempel, wenn das Remote-Ergebnis aus dem Cache kommt. */
  cached?: string;
};

type GithubInfo = { visibility: string; archived: boolean };

export type RepoCheckDeps = {
  cloneRoot?: typeof cloneRoot;
  now?: () => Date;
  github?: (owner: string, repo: string) => Promise<GithubInfo | undefined>;
  lsRemote?: (
    url: string,
  ) => Promise<{ ok: true; refs: string[] } | { ok: false; message: string }>;
};

const TTL_MS = 24 * 3_600_000;
const NETWORK_TIMEOUT_MS = 20_000;
const COMMIT_LIKE = /^[0-9a-f]{7,40}$/;
const GITHUB_CANONICAL = /^github\.com\/([^/]+)\/([^/]+)$/;

/** Cache-Datei der Remote-Ergebnisse. */
export function repoCheckCachePath(backeHome: string): string {
  return join(backeHome, 'cache', 'repo-check.json');
}

type CacheEntry = { checked: string; result: { refs: string[]; github?: GithubInfo } };
type Cache = { version: 1; entries: Record<string, CacheEntry> };

function isGithubInfo(v: unknown): v is GithubInfo {
  const g = v as GithubInfo | null;
  return typeof g?.visibility === 'string' && typeof g.archived === 'boolean';
}

function isEntry(v: unknown): v is CacheEntry {
  const e = v as CacheEntry | null;
  const r = e?.result as CacheEntry['result'] | undefined;
  return (
    typeof e?.checked === 'string' &&
    Array.isArray(r?.refs) &&
    r.refs.every((x) => typeof x === 'string') &&
    (r.github === undefined || isGithubInfo(r.github))
  );
}

/** Liest den Cache; fehlt er oder ist er kaputt, ein leerer (stillschweigend). */
async function readCache(file: string): Promise<Cache> {
  const empty: Cache = { version: 1, entries: {} };
  try {
    const raw = JSON.parse(await readFile(file, 'utf8')) as Cache | null;
    if (raw?.version !== 1 || typeof raw.entries !== 'object' || raw.entries === null) return empty;
    const entries: Record<string, CacheEntry> = {};
    for (const [key, value] of Object.entries(raw.entries)) {
      if (!isEntry(value)) return empty;
      entries[key] = value;
    }
    return { version: 1, entries };
  } catch {
    return empty;
  }
}

/** URL, die `git ls-remote` versteht: Kurzform `gh:` und kanonische Formen werden ausgeschrieben. */
function gitUrl(url: string, canonical: string): string {
  if (/^gh:/i.test(url)) return `https://${canonical}`;
  if (/^file:\/(?!\/)/i.test(url)) return url.slice('file:'.length);
  return /^[a-z][a-z0-9+.-]*:\/\/|^[^/@]+@[^/:]+:|^\//i.test(url) ? url : `https://${canonical}`;
}

function defaultLsRemote(env: Env): NonNullable<RepoCheckDeps['lsRemote']> {
  return async (url) => {
    try {
      const r = await git(['ls-remote', '--end-of-options', url], {
        cwd: tmpdir(),
        env: transportEnv(env),
        timeoutMs: NETWORK_TIMEOUT_MS,
      });
      const refs: string[] = [];
      for (const line of r.stdout.split('\n')) {
        const ref = /^\S+\t(?:refs\/heads\/|refs\/tags\/)(.+?)(?:\^\{\})?$/.exec(line)?.[1];
        if (ref !== undefined) refs.push(ref);
      }
      return { ok: true, refs: [...new Set(refs)] };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, message };
    }
  };
}

function parseGithub(text: string): GithubInfo | undefined {
  let data: { visibility?: unknown; private?: unknown; archived?: unknown } | null;
  try {
    data = JSON.parse(text) as typeof data;
  } catch {
    return undefined;
  }
  if (typeof data?.archived !== 'boolean') return undefined;
  const visibility =
    typeof data.visibility === 'string'
      ? data.visibility
      : typeof data.private === 'boolean'
        ? data.private
          ? 'private'
          : 'public'
        : undefined;
  return visibility === undefined ? undefined : { visibility, archived: data.archived };
}

/** `gh api repos/<o>/<r>`, wenn `gh` im PATH liegt, sonst die REST-API (mit `GITHUB_TOKEN`, falls gesetzt). */
function defaultGithub(env: Env): NonNullable<RepoCheckDeps['github']> {
  return async (owner, repo) => {
    const gh = await findOnPath(env, 'gh');
    if (gh !== undefined) {
      const { stdout } = await promisify(execFile)(gh, ['api', `repos/${owner}/${repo}`], {
        env: { ...env },
        timeout: NETWORK_TIMEOUT_MS,
      });
      return parseGithub(stdout);
    }
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'backe',
    };
    const token = env.GITHUB_TOKEN;
    if (token !== undefined && token !== '') headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`https://api.github.com/repos/${owner}/${repo}`, {
      headers,
      signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return parseGithub(await res.text());
  };
}

type RepoItem = {
  name: string;
  url?: string;
  canonical?: string;
  defaultRef?: string;
  refs: string[];
  findings: RepoFinding[];
  github?: GithubInfo;
  cached?: string;
};

/**
 * Prüft die Repos des Backlogs; `names` leer oder fehlend heißt alle. Unbekannter Name → `not_found`.
 * `notices` nennt, was keinem Repo zuzuordnen ist (ungültige Refs auf nicht registrierte Repos),
 * unabhängig von `names`.
 */
export async function checkRepoResult(
  ctx: ResolvedContext,
  input: { names?: string[]; remote?: boolean; fresh?: boolean },
  deps: RepoCheckDeps = {},
): Promise<{ repos: RepoCheck[]; notices: Notice[] }> {
  const { root, snapshot: s } = await openSnapshot(ctx);

  const refsOf = new Map<string, Set<string>>();
  for (const { data } of s.issues.values()) {
    for (const r of data.repos ?? []) {
      const { name, ref } = parseRepoRef(r);
      if (ref === undefined) continue;
      const set = refsOf.get(name) ?? new Set<string>();
      set.add(ref);
      refsOf.set(name, set);
    }
  }

  const canonicals = new Map<string, string[]>();
  for (const [name, { data }] of s.repos) {
    if (data.url === undefined) continue; // ohne Remote gibt es nichts, was sich teilen ließe
    const canonical = normalizeRepoUrl(data.url);
    canonicals.set(canonical, [...(canonicals.get(canonical) ?? []), name]);
  }

  const items: RepoItem[] = [];
  for (const [name, { data }] of s.repos) {
    const canonical = data.url === undefined ? undefined : normalizeRepoUrl(data.url);
    const findings: RepoFinding[] = [];
    if (canonical !== undefined) {
      const twins = (canonicals.get(canonical) ?? []).filter((n) => n !== name);
      if (twins.length > 0) {
        findings.push({
          level: 'error',
          kind: 'local',
          message: m.canonicalUrlShared(canonical, twins),
        });
      }
    }
    items.push({
      name,
      ...(data.url === undefined ? {} : { url: data.url }),
      ...(canonical === undefined ? {} : { canonical }),
      ...(data.default_ref === undefined ? {} : { defaultRef: data.default_ref }),
      refs: [...(refsOf.get(name) ?? [])].sort(compareCodeUnits),
      findings,
    });
  }
  const broken = s.problems.filter((p) => p.kind === 'repo');
  for (const p of broken) {
    const name = p.key ?? p.path.replace(/^repos\//, '').replace(/\.md$/, '');
    items.push({
      name,
      url: '',
      refs: [],
      findings: [{ level: 'error', kind: 'local', message: p.message }],
    });
  }
  // Jede Bindung wird geprüft (repos.md §2.7), auch eine ohne Entität, etwa nach einem `repo rm`
  // auf einem anderen Host.
  const backlog = ctx.backlog.value;
  for (const [name, path] of repoBindings(ctx.userConfig, ctx.homes, backlog)) {
    if (items.some((i) => i.name === name)) continue;
    const message = m.bindingWithoutEntry(path, name, backlog);
    items.push({ name, refs: [], findings: [{ level: 'warning', kind: 'local', message }] });
  }
  const notices = await addInvalidIssueRefs(root, s.problems, items);
  items.sort((a, b) => compareCodeUnits(a.name, b.name));

  let selected = items;
  if (input.names !== undefined && input.names.length > 0) {
    const wanted = new Set(input.names);
    for (const name of wanted) {
      if (!items.some((i) => i.name === name)) {
        throw new BackeError('not_found', repoLocalMessages.repoNotFound(name), {
          hint: repoLocalMessages.repoNotFoundHint,
        });
      }
    }
    selected = items.filter((i) => wanted.has(i.name));
  }

  const registered = selected.filter((i) => s.repos.has(i.name));
  await checkBindings(ctx, registered, deps.cloneRoot ?? cloneRoot);
  if (input.remote === true) {
    for (const i of registered) {
      if (i.canonical === undefined) {
        notices.push({
          code: 'repo_without_url',
          message: m.skippedWithoutUrl(i.name),
          ids: [i.name],
        });
      }
    }
    await checkRemote(ctx, selected, input.fresh === true, deps);
  }

  const repos = selected.map((i) => ({
    name: i.name,
    ...(i.url === undefined ? {} : { url: i.url }),
    ...(i.canonical === undefined ? {} : { canonical: i.canonical }),
    findings: i.findings,
    ...(i.github === undefined ? {} : { github: i.github }),
    ...(i.cached === undefined ? {} : { cached: i.cached }),
  }));
  return { repos, notices };
}

/**
 * Bindungen (repos.md §2.4, §2.7): eine auf die Wurzel eines Git-Clones ist in Ordnung; eine auf
 * ein Unterverzeichnis, ein Verzeichnis ohne Clone oder einen Pfad, der sich nicht prüfen lässt, ist
 * ein Fehler, eine auf einen fehlenden Pfad eine Warnung, denn das Repo zählt dann als ungebunden.
 */
async function checkBindings(
  ctx: ResolvedContext,
  items: readonly RepoItem[],
  detect: typeof cloneRoot,
): Promise<void> {
  const bindings = repoBindings(ctx.userConfig, ctx.homes, ctx.backlog.value);
  for (const item of items) {
    const path = bindings.get(item.name);
    if (path === undefined) continue;
    let physical: string;
    try {
      await stat(path);
      physical = await realpath(path);
    } catch (error) {
      // Nur ein fehlender Pfad zählt als ungebunden; einer, der sich nicht prüfen lässt, ist ein Fehler.
      const finding: RepoFinding = isMissing(error)
        ? { level: 'warning', kind: 'local', message: m.bindingMissing(path) }
        : {
            level: 'error',
            kind: 'local',
            message: m.bindingUnreadable(
              path,
              (error as NodeJS.ErrnoException).code ?? String(error),
            ),
          };
      item.findings.push(finding);
      continue;
    }
    try {
      if ((await detect(path))?.root !== physical) {
        item.findings.push({ level: 'error', kind: 'local', message: m.bindingNotRoot(path) });
      }
    } catch (error) {
      // Ein Fehler der Sache bei einer Bindung bricht nicht die Prüfung der übrigen ab.
      if (!(error instanceof BackeError || isSystemError(error))) throw error;
      const reason = error.message;
      item.findings.push({
        level: 'error',
        kind: 'local',
        message: m.bindingUnreadable(path, reason),
      });
    }
  }
}

/**
 * Issues mit ungültigem `name@ref` fallen aus dem Snapshot (sie stehen in `problems`). Ihre rohen
 * `repos` werden hier sicher gelesen und der Fehler dem Repo zugeordnet; gibt es kein Repo dieses
 * Namens, wird er ein Hinweis statt still zu verschwinden.
 */
async function addInvalidIssueRefs(
  root: string,
  problems: readonly Problem[],
  items: readonly RepoItem[],
): Promise<Notice[]> {
  const notices: Notice[] = [];
  for (const p of problems) {
    if (p.kind !== 'issue' || p.key === undefined) continue;
    let repos: unknown;
    try {
      repos = parseEntityFile(await readFile(join(root, p.path), 'utf8'), p.path).data.repos;
    } catch {
      continue; // nicht lesbar oder kein Frontmatter: das Problem selbst meldet `validation` anderswo
    }
    if (!Array.isArray(repos)) continue;
    for (const raw of repos) {
      if (typeof raw !== 'string' || raw.indexOf('@') < 0) continue;
      const at = raw.indexOf('@');
      const ref = raw.slice(at + 1);
      if (isGitArg(ref) && isGitRef(ref)) continue;
      const name = raw.slice(0, at);
      const message = m.invalidIssueRef(p.key, p.path, ref);
      const item = items.find((i) => i.name === name);
      if (item === undefined) {
        notices.push({
          code: 'unknown_repo',
          message: m.withUnregisteredRepo(message, name),
          ids: [p.key],
        });
      } else {
        item.findings.push({ level: 'error', kind: 'local', message });
      }
    }
  }
  return notices;
}

type Remote = { refs: string[]; github?: GithubInfo; cached?: string; githubFinding?: RepoFinding };

/** Remote-Teil: ls-remote (mit Cache), Refs gegen die Remote-Refs, GitHub-Status. */
async function checkRemote(
  ctx: ResolvedContext,
  items: RepoItem[],
  fresh: boolean,
  deps: RepoCheckDeps,
): Promise<void> {
  const now = deps.now ?? (() => new Date());
  const lsRemote = deps.lsRemote ?? defaultLsRemote(ctx.env);
  const github = deps.github ?? defaultGithub(ctx.env);
  const file = repoCheckCachePath(ctx.homes.backeHome);
  const cache = await readCache(file);
  let dirty = false;
  const seen = new Map<string, Promise<Remote | string>>();

  const fetchRemote = async (item: RepoItem, canonical: string): Promise<Remote | string> => {
    const t = now();
    const hit = cache.entries[canonical];
    const age = hit === undefined ? Number.NaN : t.getTime() - Date.parse(hit.checked);
    const usable = !fresh && hit !== undefined && age >= 0 && age < TTL_MS;
    const gh = GITHUB_CANONICAL.exec(canonical) ?? undefined;
    let refs: string[];
    let info = usable ? hit.result.github : undefined;
    let checked = t.toISOString();
    if (usable) {
      refs = hit.result.refs;
      checked = hit.checked;
    } else {
      const r = await lsRemote(gitUrl(item.url as string, canonical));
      if (!r.ok) return r.message;
      refs = r.refs;
    }
    const out: Remote = { refs };
    if (usable) out.cached = hit.checked;
    if (gh !== undefined && info === undefined) {
      try {
        info = await github(gh[1] as string, gh[2] as string);
        if (info === undefined) {
          out.githubFinding = {
            level: 'info',
            kind: 'github',
            message: m.githubNoUsableAnswer,
          };
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        out.githubFinding = {
          level: 'warning',
          kind: 'github',
          message: m.githubRequestFailed(message),
        };
      }
    }
    if (gh !== undefined && info !== undefined) out.github = info;
    if (!usable || (hit?.result.github === undefined && info !== undefined)) {
      cache.entries[canonical] = {
        checked,
        result: { refs, ...(info === undefined ? {} : { github: info }) },
      };
      dirty = true;
    }
    return out;
  };

  for (const item of items) {
    const canonical = item.canonical;
    if (canonical === undefined) continue;
    let pending = seen.get(canonical);
    if (pending === undefined) {
      pending = fetchRemote(item, canonical);
      seen.set(canonical, pending);
    }
    const remote = await pending;
    if (typeof remote === 'string') {
      item.findings.push({
        level: 'error',
        kind: 'network',
        message: m.unreachable(remote),
      });
      continue;
    }
    if (remote.cached !== undefined) item.cached = remote.cached;
    if (remote.github !== undefined) {
      item.github = remote.github;
      if (remote.github.archived) {
        item.findings.push({ level: 'warning', kind: 'github', message: m.repoArchived });
      }
    }
    if (remote.githubFinding !== undefined) item.findings.push(remote.githubFinding);

    const known = new Set(remote.refs);
    // Ein Ref kann seit dem Cache-Eintrag angelegt worden sein; die Meldung sagt, wie man neu prüft.
    const stale = remote.cached === undefined ? '' : m.staleCache(remote.cached);
    const wanted: [string, string][] = [];
    if (item.defaultRef !== undefined) wanted.push(['default_ref', item.defaultRef]);
    for (const ref of item.refs) wanted.push(['Ref', ref]);
    for (const [label, ref] of wanted) {
      if (COMMIT_LIKE.test(ref)) {
        item.findings.push({
          level: 'info',
          kind: 'ref',
          message: m.looksLikeCommit(label, ref),
        });
      } else if (!known.has(ref)) {
        item.findings.push({
          level: 'error',
          kind: 'ref',
          message: m.missingOnRemote(label, ref, stale),
        });
      }
    }
  }

  if (dirty) {
    try {
      await mkdir(dirname(file), { recursive: true });
      await writeFileAtomic(file, `${JSON.stringify(cache)}\n`);
    } catch {
      // Bewusst still und nicht fatal: Der Cache ist nur eine Beschleunigung; ein nicht schreibbares Verzeichnis ist kein Prüfergebnis.
    }
  }
}

/**
 * Exit-Fehler nach dem Bericht: lokale oder Ref-Fehler → `validation`, nur Erreichbarkeitsfehler
 * → `sync`, sonst keiner.
 */
export function repoCheckExit(checks: readonly RepoCheck[]): BackeError | undefined {
  const errors = checks.flatMap((c) => c.findings).filter((f) => f.level === 'error');
  if (errors.length === 0) return undefined;
  const message = m.errorCount(errors.length);
  const content = errors.some((f) => f.kind === 'local' || f.kind === 'ref');
  return new BackeError(content ? 'validation' : 'sync', message);
}
