/** Lokale Pfade der Project-Repos (repos.md §2.4, §2.7): `repo where` und `repo scan`. */
import type { Dirent } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { physicalPath } from '../context/paths.ts';
import { repoBindings } from '../context/repo-bindings.ts';
import type { ResolvedContext } from '../context/resolve.ts';
import { type ConfigEdit, updateUserConfig } from '../context/user-config.ts';
import { compareCodeUnits } from '../core/compare.ts';
import { BackeError } from '../core/errors.ts';
import type { UserConfig } from '../core/schemas.ts';
import { normalizeRepoUrl } from '../core/url.ts';
import { gitRemotes } from '../git/query.ts';
import { isMissing } from '../store/files.ts';
import { openSnapshot } from './read.ts';
import { m } from './repo-local.messages.ts';

const SCAN_DEPTH = 4;

/** Ein Project-Repo mit seiner Bindung auf diesem Host; `url` und `canonical` nur mit Remote. */
export type LocalRepo = {
  name: string;
  url?: string;
  canonical?: string;
  defaultRef?: string;
  path: string;
};

/**
 * Nick → Entität im Backlog → Bindung im aktiven Backlog (repos.md §2.7, `repo where`). Ohne
 * Bindung oder ohne Verzeichnis `not_found` mit dem Hinweis, wie sie entsteht: `repo scan` nur für
 * ein Project-Repo mit `url`, denn der Scan erkennt Clones an ihrem Remote.
 */
export async function locateRepo(ctx: ResolvedContext, name: string): Promise<LocalRepo> {
  const { snapshot: s } = await openSnapshot(ctx);
  const repo = s.repos.get(name);
  if (repo === undefined) {
    throw new BackeError('not_found', m.repoNotFound(name), {
      hint: m.repoNotFoundHint,
    });
  }
  const { url, default_ref: defaultRef } = repo.data;
  const known = {
    name,
    ...(url === undefined ? {} : { url, canonical: normalizeRepoUrl(url) }),
    ...(defaultRef === undefined ? {} : { defaultRef }),
  };
  const hint = url === undefined ? m.addHint(name) : m.scanOrAddHint(name);
  const path = repoBindings(ctx.userConfig, ctx.homes, ctx.backlog.value).get(name);
  if (path === undefined) {
    const details = {
      ...(known.url === undefined ? {} : { url: known.url, canonical: known.canonical }),
      ...(defaultRef === undefined ? {} : { default_ref: defaultRef }),
    };
    throw new BackeError('not_found', m.noLocalPath(name), {
      hint,
      ...(Object.keys(details).length === 0 ? {} : { details }),
    });
  }
  if (!(await present(path, hint))) {
    throw new BackeError('not_found', m.pathMissing(path), { hint });
  }
  return { ...known, path };
}

/**
 * Gibt es den gebundenen Pfad? Fehlt er, `false`. Scheitert schon das Nachsehen (etwa ohne
 * Suchrecht im Elternverzeichnis), ist die Bindung unbrauchbar: `validation` wie bei `repo scan`.
 */
async function present(path: string, hint: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    const code = (error as NodeJS.ErrnoException).code ?? String(error);
    throw new BackeError('validation', m.notSearchable(path, code), { hint });
  }
}

/**
 * Hat ein Fehler von `locateRepo` die Ursache »kein brauchbarer lokaler Pfad«: keiner
 * eingetragen, er fehlt (`not_found`), oder er lässt sich nicht auflösen oder durchsuchen
 * (`validation`)?
 */
export function noLocalPath(error: unknown): boolean {
  return error instanceof BackeError && (error.code === 'not_found' || error.code === 'validation');
}

export type ScanStatus = 'new' | 'unchanged' | 'differs' | 'overwritten' | 'taken';

export type ScanEntry = {
  name: string;
  path: string;
  status: ScanStatus;
  previous?: string;
  /** Bei `taken`: der Nick, an den der Clone schon gebunden ist. */
  other?: string;
};

/** Git-Repos unter `dir` (Tiefe ≤ 4): ohne versteckte Verzeichnisse, `node_modules` und Symlinks. */
async function findClones(dir: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (path: string, depth: number): Promise<void> => {
    let entries: Dirent[];
    try {
      entries = await readdir(path, { withFileTypes: true });
    } catch (error) {
      if (depth > 0) return; // unlesbare Unterverzeichnisse werden übersprungen
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new BackeError('not_found', m.pathMissing(path));
      }
      const code = (error as NodeJS.ErrnoException).code ?? String(error);
      throw new BackeError('validation', m.notSearchable(path, code));
    }
    if (entries.some((e) => e.name === '.git')) {
      found.push(path);
      return;
    }
    if (depth >= SCAN_DEPTH) return;
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.') || e.name === 'node_modules') continue;
      await walk(join(path, e.name), depth + 1);
    }
  };
  await walk(dir, 0);
  return found;
}

async function canonicalRemotes(path: string): Promise<Set<string>> {
  const out = new Set<string>();
  let remotes: { url: string }[];
  try {
    remotes = await gitRemotes(path);
  } catch {
    return out; // kein lesbares Repo (kaputtes .git, fremder Besitzer): überspringen
  }
  for (const { url } of remotes) {
    try {
      out.add(normalizeRepoUrl(url));
    } catch {
      // Remote-URL ohne kanonische Form: kann nicht registriert sein
    }
  }
  return out;
}

/** Physischer Pfad, oder `undefined`, wenn es ihn nicht gibt. */
async function existing(path: string): Promise<string | undefined> {
  try {
    await stat(path);
    return await physicalPath(path);
  } catch {
    return undefined;
  }
}

/**
 * Sucht Clones der Project-Repos des aktiven Backlogs unter `dir` (Remote passt zu `url`) und
 * bindet sie (repos.md §2.7, eine Änderung der User-Config je Lauf). Eine Bindung auf einen anderen
 * existierenden Pfad bleibt, außer mit `force`; eine auf einen fehlenden zählt als ungebunden. Ein
 * Clone, den schon ein anderer Nick bindet, bleibt, wie er ist (`taken`). `dryRun` schreibt nichts.
 * `hooks.beforeLock` ist ein Testhaken zwischen dem Suchen und dem Config-Lock.
 */
export async function scanRepos(
  ctx: ResolvedContext,
  dir: string,
  input: { force?: boolean; dryRun?: boolean },
  hooks: { beforeLock?: () => Promise<void> } = {},
): Promise<ScanEntry[]> {
  const { snapshot: s } = await openSnapshot(ctx);
  const registered = new Map<string, string>(); // kanonisch → erster Name
  for (const [name, { data }] of [...s.repos.entries()].sort(([a], [b]) =>
    compareCodeUnits(a, b),
  )) {
    if (data.url === undefined) continue;
    const canonical = normalizeRepoUrl(data.url);
    if (!registered.has(canonical)) registered.set(canonical, name);
  }

  const matches: { name: string; path: string }[] = [];
  for (const clone of await findClones(dir)) {
    const path = await physicalPath(clone);
    for (const canonical of await canonicalRemotes(clone)) {
      const name = registered.get(canonical);
      if (name !== undefined) matches.push({ name, path });
    }
  }
  matches.sort((a, b) => compareCodeUnits(a.name, b.name) || compareCodeUnits(a.path, b.path));

  const force = input.force === true;
  if (input.dryRun === true) return (await scanPlan(ctx, ctx.userConfig, matches, force)).entries;
  // Entschieden wird unter dem Config-Lock auf dem frischen Stand, wie bei `bindRepo`.
  let entries: ScanEntry[] = [];
  await hooks.beforeLock?.();
  await updateUserConfig(ctx.homes.backeHome, async (cfg) => {
    const planned = await scanPlan(ctx, cfg, matches, force);
    entries = planned.entries;
    return planned.edits;
  });
  return entries;
}

/** Status je Treffer und die Edits der User-Config `cfg` für einen Lauf von `scanRepos`. */
async function scanPlan(
  ctx: ResolvedContext,
  cfg: UserConfig,
  matches: { name: string; path: string }[],
  force: boolean,
): Promise<{ entries: ScanEntry[]; edits: ConfigEdit[] }> {
  const backlog = ctx.backlog.value;
  // Nick → physischer Pfad der Bindung, soweit es ihn gibt.
  const current = new Map<string, string>();
  for (const [nick, path] of repoBindings(cfg, ctx.homes, backlog)) {
    const target = await existing(path);
    if (target !== undefined) current.set(nick, target);
  }
  const chosen = new Set<string>();
  const entries: ScanEntry[] = [];
  const edits: ConfigEdit[] = [];
  for (const { name, path } of matches) {
    const old = current.get(name);
    if (chosen.has(name)) {
      // Weiterer Clone desselben Repos in diesem Lauf: der erste (nach Pfad) gilt.
      entries.push({ name, path, status: 'differs', previous: old as string });
      continue;
    }
    if (old === path) {
      entries.push({ name, path, status: 'unchanged' });
      chosen.add(name);
      continue;
    }
    const other = [...current].find(([nick, bound]) => nick !== name && bound === path)?.[0];
    if (other !== undefined) {
      // Ein Pfad hat höchstens einen Nick (repos.md §2.4), auch mit `force`.
      entries.push({ name, path, status: 'taken', other });
      continue;
    }
    if (old === undefined) {
      entries.push({ name, path, status: 'new' });
    } else if (force) {
      entries.push({ name, path, status: 'overwritten', previous: old });
    } else {
      entries.push({ name, path, status: 'differs', previous: old });
      continue;
    }
    current.set(name, path);
    chosen.add(name);
    edits.push({ path: ['backlogs', backlog, 'repos', name], value: path });
  }
  return { entries, edits };
}
