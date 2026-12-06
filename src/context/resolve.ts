import { readdir, readFile } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { compareCodeUnits } from '../core/compare.ts';
import { BackeError } from '../core/errors.ts';
import {
  BACKLOG_NAME_RE,
  isHandle,
  isProjectPath,
  isSprintSlug,
  nickCandidates,
} from '../core/names.ts';
import type { Repo, UserConfig } from '../core/schemas.ts';
import { normalizeRepoUrl } from '../core/url.ts';
import { cloneRoot, gitRemotes, gitToplevel } from '../git/query.ts';
import { exists, fsFailure, isMissing } from '../store/files.ts';
import { readJsonc } from '../store/jsonc.ts';
import { BACKLOG_CONFIG } from '../store/layout.ts';
import { loadRepoRegistry, type StoredEntity } from '../store/snapshot.ts';
import { type Env, envValue, expandPath, type Homes, physicalPath, resolveHomes } from './paths.ts';
import { findProjectConfig, type ProjectConfigLevel } from './project-config.ts';
import {
  checkedClonePath,
  findBacklogByRemote,
  leavesHome,
  managedClonePath,
  managedDir,
  underBacklogsDir,
} from './registry.ts';
import { bindingOf, boundNick } from './repo-bindings.ts';
import { m } from './resolve.messages.ts';
import { readUserConfig, userConfigPath } from './user-config.ts';

export type ContextFlags = { backlog?: string; as?: string; project?: string; sprint?: string };
/** `noRepo`: kein Project-Repo im Kontext, ohne es zu suchen (`backe ui`, repos.md §2.10). */
export type ContextInput = { cwd: string; env: Env; flags: ContextFlags; noRepo?: true };
export type SourceKind =
  | 'flag'
  | 'env'
  | 'backlog-repo'
  | 'project-local'
  | 'project'
  | 'user-backlog'
  | 'user-default'
  | 'user-current'
  | 'remote'
  | 'binding'
  | 'new'
  | 'none';
export type Source = { kind: SourceKind; detail?: string };
export type Resolved<T> = { value: T; source: Source };
export type ResolvedContext = {
  /** Das Eingabe-Env von `resolveContext`. */
  env: Env;
  homes: Homes;
  userConfig: UserConfig;
  /**
   * `workingCopy`: die eine Arbeitskopie des Backlogs auf diesem Host (backe.md §2.16.1), in die
   * jede Identität schreibt; `root`: woraus gelesen wird — sie, solange es sie gibt.
   */
  backlog: Resolved<string> & {
    root: string | undefined;
    workingCopy: string;
  };
  user: Resolved<string | undefined> & { key: string | undefined };
  project: Resolved<string | undefined>;
  sprint: Resolved<string | undefined>;
  /**
   * Das Project-Repo des Kontexts (repos.md §2.5). `root`: Wurzel des Clones von `cwd`, sofern er
   * kein Backlog-Repo ist; `isNew`: ein Kandidat, den erst ein Write einträgt; `unnamed`: beide
   * Nick-Kandidaten sind vergeben, `value` bleibt leer.
   */
  repo: Resolved<string | null | undefined> & { root?: string; isNew?: true; unnamed?: true };
};

const NONE: Source = { kind: 'none' };
const PATH_PREFIXES = ['/', './', '../', '~'];

type Ref = { kind: 'name' | 'path' | 'url'; value: string };

/**
 * Ein Backlog-Wert aus Flag oder Env: Name, Remote-URL oder Pfad. Einen Pfad nimmt `resolveRef`
 * nur unter `<BACKE_HOME>/backlogs/` (repos.md §2.3).
 */
export function classifyBacklogRef(value: string): Ref {
  if (BACKLOG_NAME_RE.test(value)) return { kind: 'name', value };
  const pathLike =
    value === '.' || value === '..' || PATH_PREFIXES.some((prefix) => value.startsWith(prefix));
  if (pathLike) return { kind: 'path', value };
  return { kind: 'url', value: normalizeRepoUrl(value) };
}

/** Liest nur `name` aus `.backe/backlog.jsonc`, damit eine neuere Formatversion den Kontext nicht bricht. */
export async function readBacklogName(root: string): Promise<string | undefined> {
  const file = join(root, BACKLOG_CONFIG);
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw fsFailure(file, error);
  }
  const raw = readJsonc(text, file);
  const name =
    typeof raw === 'object' && raw !== null ? (raw as { name?: unknown }).name : undefined;
  if (typeof name !== 'string' || !BACKLOG_NAME_RE.test(name)) {
    throw new BackeError('validation', m.invalidBacklogName(file));
  }
  return name;
}

function describe(source: Source): string {
  return source.detail === undefined ? source.kind : `${source.kind} ${source.detail}`;
}

function validHandle(handle: string, source: Source): string {
  if (!isHandle(handle)) {
    throw new BackeError('validation', m.invalidHandle(handle, describe(source)));
  }
  return handle;
}

type Level = ProjectConfigLevel | undefined;

/** `backlog` einer Projekt-Config-Ebene; `.backlog.local.jsonc` gewinnt vor `.backlog.jsonc`. */
function levelBacklog(level: Level): Resolved<string> | undefined {
  const local = level?.local;
  if (local?.config.backlog !== undefined) {
    return { value: local.config.backlog, source: { kind: 'project-local', detail: local.file } };
  }
  const shared = level?.shared;
  if (shared?.config.backlog !== undefined) {
    return { value: shared.config.backlog, source: { kind: 'project', detail: shared.file } };
  }
  return undefined;
}

/**
 * Die Ebene gilt nur für den Backlog, den sie nennt (als Name oder über die kanonische URL);
 * ohne `backlog`-Key gilt sie für jeden Backlog.
 */
export function levelFor(level: Level, cfg: UserConfig, backlog: string): Level {
  const named = levelBacklog(level);
  if (named === undefined) return level;
  if (BACKLOG_NAME_RE.test(named.value)) return named.value === backlog ? level : undefined;
  // Kein Name, also eine Remote-URL; das Schema der Projekt-Config lässt nur normalisierbare zu.
  const remote = cfg.backlogs?.[backlog]?.remote;
  const wanted = normalizeRepoUrl(named.value);
  return remote !== undefined && canonicalOrUndefined(remote) === wanted ? level : undefined;
}

type Found = { name: string; source: Source; bound?: string };

/**
 * Bindet einen Clone je Handle älterer Versionen unter `<BACKE_HOME>/backlogs/` direkt über sein
 * Git-Toplevel (repos.md §2.3); der Name kommt aus `.backe/backlog.jsonc`. Jeder andere Pfad ist
 * `validation` mit dem Hinweis auf `backe backlog import`.
 */
async function bindPath(path: string, source: Source, homes: Homes): Promise<Found> {
  if (!(await underBacklogsDir(homes, path))) {
    throw new BackeError('validation', m.backlogPathNotAllowed(path, describe(source)), {
      hint: `backe backlog import ${path}`,
    });
  }
  const top = (await exists(path)) ? await gitToplevel(path) : undefined;
  const name = top === undefined ? undefined : await readBacklogName(top);
  if (top === undefined || name === undefined) {
    throw new BackeError('not_found', m.notAWorkingCopy(path, describe(source)));
  }
  return { name, source, bound: top };
}

function byName(cfg: UserConfig, name: string, source: Source): Found {
  if (cfg.backlogs?.[name] === undefined) {
    throw new BackeError('not_found', m.backlogNotRegistered(name, describe(source)), {
      hint: 'backe backlog list',
    });
  }
  return { name, source };
}

function byRemote(cfg: UserConfig, url: string, source: Source): Found {
  const name = findBacklogByRemote(cfg, url);
  if (name === undefined) {
    throw new BackeError('not_found', m.backlogNotRegistered(url, describe(source)), {
      hint: `backe backlog clone ${url}`,
    });
  }
  return { name, source };
}

/**
 * Der Clone von `cwd`: sein Toplevel und, wenn er kein Backlog-Repo ist, die Wurzel seines
 * Project-Repos. Höchstens ein `rev-parse` je `resolveContext`, jeder weitere Aufruf liest das
 * Ergebnis.
 */
type CwdClone = () => Promise<{ top: string; root?: string; bare?: boolean } | undefined>;

type RefContext = { cfg: UserConfig; homes: Homes; cwd: string; cwdClone: CwdClone };

/**
 * Ein Git-Repo mit `.backe/backlog.jsonc` ist ein Backlog-Repo und nie Project-Repo, ebenso alles
 * unter `<BACKE_HOME>/backlogs/` (repos.md §2.5).
 */
export async function detectClone(cwd: string, homes: Homes): ReturnType<CwdClone> {
  const clone = await cloneRoot(cwd);
  if (clone === undefined) return undefined;
  const backlogRepo =
    (await exists(join(clone.top, BACKLOG_CONFIG))) ||
    (await exists(join(clone.root, BACKLOG_CONFIG))) ||
    (await underBacklogsDir(homes, clone.root));
  return backlogRepo ? { top: clone.top } : clone;
}

/** Ein Backlog-Wert aus Flag oder Env (repos.md §2.3). */
async function resolveRef(value: string, source: Source, ctx: RefContext): Promise<Found> {
  let ref: Ref;
  try {
    ref = classifyBacklogRef(value);
  } catch (error) {
    // normalizeRepoUrl wirft nur `validation`; die Quelle gehört in die Meldung.
    const e = error as BackeError;
    throw new BackeError('validation', m.sourceSuffix(e.message, describe(source)), {
      ...(e.hint === undefined ? {} : { hint: e.hint }),
    });
  }
  if (ref.kind === 'name') return byName(ctx.cfg, ref.value, source);
  if (ref.kind === 'path') {
    const path = expandPath(ref.value, { home: ctx.homes.home, base: ctx.cwd });
    return bindPath(path, source, ctx.homes);
  }
  return byRemote(ctx.cfg, value, source);
}

/**
 * Der registrierte Backlog, dessen Arbeitskopie (`managedClonePath`) `cwdPhysical` enthält;
 * physisch verglichen, ohne git.
 */
export async function inManagedClone(
  homes: Homes,
  cfg: UserConfig,
  cwdPhysical: string,
): Promise<string | undefined> {
  for (const name of Object.keys(cfg.backlogs ?? {})) {
    const clone = await physicalPath(managedClonePath(homes, name));
    if (cwdPhysical === clone || cwdPhysical.startsWith(clone + sep)) return name;
  }
  return undefined;
}

/** Erster Treffer gewinnt (repos.md §2.3). */
async function findBacklog(input: ContextInput, ctx: RefContext, level: Level): Promise<Found> {
  const { flags, env } = input;
  if (flags.backlog !== undefined) return resolveRef(flags.backlog, { kind: 'flag' }, ctx);
  const fromEnv = envValue(env, 'BACKE_BACKLOG');
  if (fromEnv !== undefined) {
    return resolveRef(fromEnv, { kind: 'env', detail: 'BACKE_BACKLOG' }, ctx);
  }
  const own = await inManagedClone(ctx.homes, ctx.cfg, await physicalPath(ctx.cwd));
  if (own !== undefined) return { name: own, source: { kind: 'backlog-repo' } };
  // Ein Backlog-Repo außerhalb von BACKE_HOME wählt nie still einen anderen Backlog (repos.md §2.2).
  const clone = await ctx.cwdClone();
  const top = clone?.top;
  if (
    top !== undefined &&
    (await exists(join(top, BACKLOG_CONFIG))) &&
    (await leavesHome(ctx.homes, top))
  ) {
    throw new BackeError('validation', m.backlogRepoOutsideHome(top, ctx.homes.backeHome), {
      hint: `backe backlog import ${top}`,
    });
  }
  const fromLevel = levelBacklog(level);
  if (fromLevel !== undefined) {
    // Die Projekt-Config nennt einen Namen oder eine Remote-URL, nie einen Pfad (Schema).
    return BACKLOG_NAME_RE.test(fromLevel.value)
      ? byName(ctx.cfg, fromLevel.value, fromLevel.source)
      : byRemote(ctx.cfg, fromLevel.value, fromLevel.source);
  }
  // Die Bindung des Project-Repos wählt den Backlog, wenn sie genau einen nennt (repos.md §3.6).
  const root = clone?.root;
  if (root !== undefined) {
    const bound = Object.keys(ctx.cfg.backlogs ?? {}).flatMap((name) => {
      const nick = boundNick(ctx.cfg, ctx.homes, name, root);
      return nick === undefined
        ? []
        : [{ name, source: { kind: 'binding' as const, detail: nick } }];
    });
    if (bound.length === 1) return bound[0] as Found;
  }
  if (ctx.cfg.current !== undefined) {
    return byName(ctx.cfg, ctx.cfg.current, { kind: 'user-current' });
  }
  throw new BackeError('usage', m.noBacklogGiven, { hint: m.noBacklogHint });
}

function findUser(
  input: ContextInput,
  cfg: UserConfig,
  backlog: string,
  level: Level,
): Resolved<string | undefined> {
  const pick = (value: string, source: Source): Resolved<string> => ({
    value: validHandle(value, source),
    source,
  });
  if (input.flags.as !== undefined) return pick(input.flags.as, { kind: 'flag' });
  const fromEnv = envValue(input.env, 'BACKE_USER');
  if (fromEnv !== undefined) return pick(fromEnv, { kind: 'env', detail: 'BACKE_USER' });
  const local = level?.local;
  if (local?.config.user !== undefined) {
    return pick(local.config.user, { kind: 'project-local', detail: local.file });
  }
  const perBacklog = cfg.backlogs?.[backlog]?.user;
  if (perBacklog !== undefined) return pick(perBacklog, { kind: 'user-backlog' });
  if (cfg.user !== undefined) return pick(cfg.user, { kind: 'user-default' });
  return { value: undefined, source: NONE };
}

type ScopedKey = 'project' | 'sprint';
const SCOPED: Record<
  ScopedKey,
  {
    env: string;
    valid: (value: string) => boolean;
    invalid: (value: string, source: string) => string;
  }
> = {
  // Der Text wird erst bei der Meldung gelesen, damit die Locale beim Import nicht einfriert.
  project: {
    env: 'BACKE_PROJECT',
    valid: isProjectPath,
    invalid: (value, source) => m.invalidProjectPath(value, source),
  },
  sprint: {
    env: 'BACKE_SPRINT',
    valid: isSprintSlug,
    invalid: (value, source) => m.invalidSprintSlug(value, source),
  },
};

/** project/sprint: Flag, Env, lokale und geteilte Projekt-Config, Backlog-Eintrag, globaler Default. */
function findScoped(
  key: ScopedKey,
  input: ContextInput,
  cfg: UserConfig,
  backlog: string,
  level: Level,
): Resolved<string | undefined> {
  const { env: envName, valid, invalid } = SCOPED[key];
  const pick = (value: string, source: Source): Resolved<string> => {
    if (!valid(value)) {
      throw new BackeError('validation', invalid(value, describe(source)));
    }
    return { value, source };
  };
  const flag = input.flags[key];
  if (flag !== undefined) return pick(flag, { kind: 'flag' });
  const fromEnv = envValue(input.env, envName);
  if (fromEnv !== undefined) return pick(fromEnv, { kind: 'env', detail: envName });
  const local = level?.local;
  if (local?.config[key] !== undefined) {
    return pick(local.config[key], { kind: 'project-local', detail: local.file });
  }
  const shared = level?.shared;
  if (shared?.config[key] !== undefined) {
    return pick(shared.config[key], { kind: 'project', detail: shared.file });
  }
  const perBacklog = cfg.backlogs?.[backlog]?.[key];
  if (perBacklog !== undefined) return pick(perBacklog, { kind: 'user-backlog' });
  const global = cfg[key];
  if (global !== undefined) return pick(global, { kind: 'user-default' });
  return { value: undefined, source: NONE };
}

/** `repo` einer Projekt-Config-Ebene; `null` schaltet den Repo-Kontext ab. */
export function levelRepo(level: Level): Resolved<string | null> | undefined {
  const local = level?.local;
  if (local?.config.repo !== undefined) {
    return { value: local.config.repo, source: { kind: 'project-local', detail: local.file } };
  }
  const shared = level?.shared;
  if (shared?.config.repo !== undefined) {
    return { value: shared.config.repo, source: { kind: 'project', detail: shared.file } };
  }
  return undefined;
}

/** Kanonische URL oder `undefined`, wenn `raw` keine erkennbare Repo-URL ist. */
function canonicalOrUndefined(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  try {
    return normalizeRepoUrl(raw);
  } catch {
    return undefined;
  }
}

type RepoContext = ResolvedContext['repo'];

/**
 * Der Nick, unter dem die Clone-Wurzel `root` als Kandidat eingetragen würde (repos.md §2.5
 * »Derselbe Nick, dasselbe Repo?«). Ist `root` in `backlog` schon gebunden, ist es dieser Nick,
 * neu nur ohne Entität. Sonst gilt ein abgeleiteter Nick als frei, wenn er hier ungebunden ist und
 * es ihn nicht gibt oder sein Eintrag keine `url` trägt (dann ist er dieses Project-Repo, `isNew`
 * falsch); erst der Verzeichnisname, dann
 * `<elternverzeichnis>-<verzeichnis>`, bei einem Bare-Repo (`bare`, aus `cloneRoot`) ohne `.git`.
 * Sind beide vergeben, bleibt der Kandidat ohne Nick.
 */
export async function candidateFor(
  root: string,
  registry: Map<string, StoredEntity<Repo>>,
  cfg: UserConfig,
  homes: Homes,
  backlog: string,
  bare: boolean,
): Promise<{ nick?: string; isNew: boolean }> {
  const bound = boundNick(cfg, homes, backlog, root);
  if (bound !== undefined) return { nick: bound, isNew: !registry.has(bound) };
  for (const nick of nickCandidates(root, bare)) {
    // Gebunden an einen anderen, existierenden Pfad ist der Nick vergeben, auch ohne Entität:
    // Ein Pfad hat höchstens einen Nick, und die Bindung gewönne später gegen den Kandidaten.
    if ((await bindingOf(cfg, homes, backlog, nick)) !== undefined) continue;
    if (registry.get(nick)?.data.url === undefined) return { nick, isNew: !registry.has(nick) };
  }
  return { isNew: true };
}

/** Der erste Remote des Clones in `cwd`, dessen kanonische URL die `url` einer Entität ist. */
export async function byRemoteOf(
  cwd: string,
  registry: Map<string, StoredEntity<Repo>>,
): Promise<Resolved<string> | undefined> {
  const byUrl = new Map<string, string>();
  for (const [name, entry] of registry) {
    const canonical = canonicalOrUndefined(entry.data.url);
    if (canonical !== undefined && !byUrl.has(canonical)) byUrl.set(canonical, name);
  }
  if (byUrl.size === 0) return undefined;
  for (const remote of await gitRemotes(cwd)) {
    const canonical = canonicalOrUndefined(remote.url);
    const name = canonical === undefined ? undefined : byUrl.get(canonical);
    if (name !== undefined) return { value: name, source: { kind: 'remote', detail: remote.name } };
  }
  return undefined;
}

/**
 * Kontextwert `repo` (repos.md §2.5), erster Treffer gewinnt: Projekt-Config, Bindung im aktiven
 * Backlog, Remote, Kandidat. git wird nur für die Remotes gefragt, und erst, wenn Projekt-Config
 * und Bindung nichts gefunden haben; den Clone selbst kennt `cwdClone` schon.
 */
async function findRepo(
  cwd: string,
  cwdClone: CwdClone,
  cfg: UserConfig,
  homes: Homes,
  backlog: string,
  backlogRoot: string | undefined,
  level: Level,
): Promise<RepoContext> {
  // Die Registry wird erst geladen, wenn es einen Repo-Wert zu prüfen gibt.
  const registryOf = async () =>
    backlogRoot === undefined ? undefined : await loadRepoRegistry(backlogRoot);
  const configured = levelRepo(level);
  if (configured !== undefined) {
    if (configured.value === null) return configured;
    // Einen bekannten Nick bindet kein Write (§2.6); er braucht weder Wurzel noch git.
    const registry = await registryOf();
    if (registry === undefined || registry.has(configured.value)) return configured;
    // Ein Nick, den das Backlog nicht kennt, ist der Nick des Kandidaten, aber nur in einem Clone.
    const root = (await cwdClone())?.root;
    if (root === undefined) {
      throw new BackeError(
        'not_found',
        m.repoNotInBacklog(configured.value, describe(configured.source)),
        { hint: 'backe repo list' },
      );
    }
    const source: Source = { kind: 'new', detail: configured.source.detail as string };
    return { value: configured.value, source, root, isNew: true };
  }
  const clone = await cwdClone();
  const root = clone?.root;
  if (root === undefined) return { value: undefined, source: NONE };
  const bound = boundNick(cfg, homes, backlog, root);
  const registry = await registryOf();
  if (bound !== undefined) {
    const isNew = registry !== undefined && !registry.has(bound);
    return { value: bound, source: { kind: 'binding' }, root, ...(isNew ? { isNew } : {}) };
  }
  if (registry === undefined) return { value: undefined, source: NONE, root };
  const remote = await byRemoteOf(cwd, registry);
  if (remote !== undefined) return { ...remote, root };
  // Ein ungebundener Eintrag ohne `url` unter dem Nick ist dieses Project-Repo: Quelle `new`,
  // damit der Write bindet, aber nicht neu, denn ein `repo.add` hätte nichts einzutragen.
  const { nick, isNew } = await candidateFor(
    root,
    registry,
    cfg,
    homes,
    backlog,
    clone?.bare === true,
  );
  const source: Source = { kind: 'new' };
  if (nick === undefined) return { value: undefined, source, root, isNew: true, unnamed: true };
  return { value: nick, source, root, ...(isNew ? { isNew } : {}) };
}

/**
 * Die Arbeitskopien unter `<BACKE_HOME>/backlogs/<backlog>/` (die verwaltete und Clones älterer
 * Installationen, je Handle einer), nach Name sortiert; alles ohne `.backe/backlog.jsonc` zählt
 * nicht, ebenso ein Verzeichnis, das über einen Symlink aus `BACKE_HOME` hinausführt.
 */
export async function managedClones(homes: Homes, backlog: string): Promise<string[]> {
  const dir = managedDir(homes, backlog);
  let names: string[];
  try {
    names = (await readdir(dir)).sort(compareCodeUnits);
  } catch (error) {
    if (isMissing(error)) return [];
    throw fsFailure(dir, error);
  }
  const out: string[] = [];
  for (const name of names) {
    const clone = join(dir, name);
    if ((await exists(join(clone, BACKLOG_CONFIG))) && !(await leavesHome(homes, clone))) {
      out.push(clone);
    }
  }
  return out;
}

/**
 * Woraus `backlog` gelesen wird: die Arbeitskopie (`managedClonePath`), solange es sie gibt und
 * sie nicht über einen Symlink aus `BACKE_HOME` hinausführt (repos.md §2.2). Bis der erste Write
 * oder Sync die Clones einer älteren Installation zusammenführt (`ensureWorkingCopy`), ist es der
 * erste von ihnen (`managedClones`, ebenso geprüft); ohne beide `undefined`.
 */
export async function readRoot(homes: Homes, backlog: string): Promise<string | undefined> {
  const workingCopy = managedClonePath(homes, backlog);
  return (await exists(join(workingCopy, BACKLOG_CONFIG))) &&
    !(await leavesHome(homes, workingCopy))
    ? workingCopy
    : (await managedClones(homes, backlog))[0];
}

/** Der Key von `handle` aus `identities` der User-Config dieses Hosts, expandiert; sonst keiner. */
export function identityKey(
  cfg: UserConfig,
  homes: Homes,
  backlog: string,
  handle: string,
): string | undefined {
  const raw = cfg.identities?.[backlog]?.[handle]?.key;
  return raw === undefined
    ? undefined
    : expandPath(raw, { home: homes.home, base: homes.backeHome });
}

export async function resolveContext(input: ContextInput): Promise<ResolvedContext> {
  const homes = resolveHomes(input.env, input.cwd);
  const userConfig = await readUserConfig(homes.backeHome);
  const level = await findProjectConfig(input.cwd);
  let clone: ReturnType<CwdClone> | undefined;
  const cwdClone: CwdClone = () => {
    clone ??= detectClone(input.cwd, homes);
    return clone;
  };
  const found = await findBacklog(
    input,
    { cfg: userConfig, homes, cwd: input.cwd, cwdClone },
    level,
  );
  const scoped = levelFor(level, userConfig, found.name);
  const user = findUser(input, userConfig, found.name, scoped);
  const handle = user.value;

  let workingCopy: string;
  let root: string | undefined;
  if (found.bound !== undefined) {
    workingCopy = found.bound;
    root = found.bound;
  } else {
    workingCopy = await checkedClonePath(homes, found.name);
    root = await readRoot(homes, found.name);
    if (root !== undefined) {
      const actual = await readBacklogName(root);
      if (actual !== undefined && actual !== found.name) {
        throw new BackeError('validation', m.workingCopyOfOtherBacklog(root, actual, found.name));
      }
    }
  }

  const key = handle === undefined ? undefined : identityKey(userConfig, homes, found.name, handle);
  return {
    env: input.env,
    homes,
    userConfig,
    backlog: {
      value: found.name,
      source: found.source,
      root,
      workingCopy,
    },
    user: { ...user, key },
    project: findScoped('project', input, userConfig, found.name, scoped),
    sprint: findScoped('sprint', input, userConfig, found.name, scoped),
    repo:
      input.noRepo === true
        ? { value: undefined, source: NONE }
        : await findRepo(input.cwd, cwdClone, userConfig, homes, found.name, root, scoped),
  };
}

/**
 * Der aufgelöste Handle, ohne Key oder Arbeitskopie zu verlangen; ohne Handle derselbe
 * `usage`-Fehler wie bei `requireWriter`.
 */
export function requireUser(ctx: ResolvedContext): string {
  const handle = ctx.user.value;
  if (handle === undefined) {
    throw new BackeError('usage', m.noUserResolved, {
      hint: m.noUserHint(userConfigPath(ctx.homes.backeHome)),
    });
  }
  return handle;
}

/**
 * Jeder Schreibzugriff geht hierüber: braucht Handle und Key (backe.md §2.14); geschrieben wird
 * in die eine Arbeitskopie des Backlogs auf diesem Host, gleich mit welcher Identität (§2.16.1).
 */
export function requireWriter(ctx: ResolvedContext): {
  handle: string;
  key: string;
  workingCopy: string;
} {
  const handle = ctx.user.value;
  const file = userConfigPath(ctx.homes.backeHome);
  if (handle === undefined) {
    throw new BackeError('usage', m.noUserResolved, { hint: m.noUserHint(file) });
  }
  if (ctx.user.key === undefined) {
    throw new BackeError('usage', m.noSigningKey(handle), {
      hint: m.noSigningKeyHint(ctx.backlog.value, handle, file),
    });
  }
  return { handle, key: ctx.user.key, workingCopy: ctx.backlog.workingCopy };
}
