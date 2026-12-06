/**
 * Umstellung bestehender Hosts (repos.md §2.11): Der top-level-Key `repos` der User-Config
 * (kanonische URL → Pfad) wird zu Bindungen je Backlog (repos.md §2.4).
 */
import { findNodeAtLocation, getNodeValue, type ParseError, parseTree } from 'jsonc-parser';
import { expandPath, type Homes, physicalPath } from '../context/paths.ts';
import { managedClonePath } from '../context/registry.ts';
import { boundNick } from '../context/repo-bindings.ts';
import { readRoot } from '../context/resolve.ts';
import {
  type ConfigEdit,
  parseUserConfigText,
  readConfigText,
  updateUserConfig,
  userConfigPath,
} from '../context/user-config.ts';
import { compareCodeUnits } from '../core/compare.ts';
import type { UserConfig } from '../core/schemas.ts';
import { normalizeRepoUrl } from '../core/url.ts';
import { loadRepoRegistry } from '../store/snapshot.ts';

/** Die alten Einträge `kanonische URL → Pfad`, wenn der Text den top-level-Key `repos` trägt. */
function oldEntries(text: string): [string, string][] | undefined {
  const errors: ParseError[] = [];
  const root = parseTree(text, errors);
  const node = root === undefined ? undefined : findNodeAtLocation(root, ['repos']);
  if (errors.length > 0 || node === undefined) return undefined;
  const value: unknown = getNodeValue(node);
  return Object.entries(typeof value === 'object' && value !== null ? value : {}).filter(
    (e): e is [string, string] => typeof e[1] === 'string',
  );
}

/** Trägt die Config noch alte Einträge und ist sonst gültig? Nur dann lohnt die Umstellung. */
function pending(text: string, file: string): boolean {
  if (oldEntries(text) === undefined) return false;
  try {
    parseUserConfigText(text, file);
    return true;
  } catch {
    // Kaputt oder mit `backlogs.<n>.path`: Erst muss die Config repariert bzw. das Backlog
    // importiert sein, sonst fände die Umstellung dessen Project-Repos nicht.
    return false;
  }
}

/**
 * Kanonische URL → Nick der Project-Repos des Backlogs, gelesen, woraus auch der Kontext liest
 * (`readRoot`): Die Umstellung läuft schon vor dem ersten Sync, wenn es nur Clones je Handle gibt.
 */
async function nicksByUrl(homes: Homes, backlog: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const root = await readRoot(homes, backlog, managedClonePath(homes, backlog));
  if (root === undefined) return out;
  for (const [nick, { data }] of await loadRepoRegistry(root)) {
    if (data.url === undefined) continue;
    try {
      out.set(normalizeRepoUrl(data.url), nick);
    } catch {
      // ohne kanonische Form passt kein alter Eintrag
    }
  }
  return out;
}

/**
 * Physischer Pfad eines alten Eintrags (`~` und relative Pfade wie damals gegen das Home);
 * `undefined`, wenn er sich nicht auflösen lässt.
 */
async function oldPath(homes: Homes, value: string): Promise<string | undefined> {
  try {
    return await physicalPath(expandPath(value, { home: homes.home, base: homes.home }));
  } catch {
    return undefined;
  }
}

export type MigrationResult = {
  /** Kanonische URLs, die kein registriertes Backlog als Project-Repo führt. */
  unmatched: string[];
  /** Kanonische URLs, deren Pfad sich nicht auflösen lässt. */
  unresolvable: string[];
};

/** Die Edits der Umstellung für `cfg` und die alten Einträge, samt dem, was wegfällt. */
async function plan(
  homes: Homes,
  cfg: UserConfig,
  old: [string, string][],
): Promise<{ edits: ConfigEdit[]; result: MigrationResult }> {
  const targets = await Promise.all(
    Object.keys(cfg.backlogs ?? {})
      .sort(compareCodeUnits)
      .map(async (backlog) => ({
        backlog,
        nicks: await nicksByUrl(homes, backlog),
        // Was schon gebunden ist oder in diesem Lauf gebunden wird.
        bound: new Set(Object.keys(cfg.backlogs?.[backlog]?.repos ?? {})),
        paths: new Set<string>(),
      })),
  );
  const edits: ConfigEdit[] = [];
  const result: MigrationResult = { unmatched: [], unresolvable: [] };
  for (const [canonical, value] of old) {
    const matching = targets.filter((t) => t.nicks.has(canonical));
    if (matching.length === 0) {
      result.unmatched.push(canonical);
      continue;
    }
    const path = await oldPath(homes, value);
    if (path === undefined) {
      result.unresolvable.push(canonical);
      continue;
    }
    for (const t of matching) {
      const nick = t.nicks.get(canonical) as string;
      if (t.bound.has(nick) || t.paths.has(path)) continue;
      if (boundNick(cfg, homes, t.backlog, path) !== undefined) continue;
      t.bound.add(nick);
      t.paths.add(path);
      edits.push({ path: ['backlogs', t.backlog, 'repos', nick], value: path });
    }
  }
  edits.push({ path: ['repos'], value: undefined });
  result.unmatched.sort(compareCodeUnits);
  result.unresolvable.sort(compareCodeUnits);
  return { edits, result };
}

/**
 * Überträgt jeden Eintrag des top-level-Keys `repos` in die Bindungen aller registrierten Backlogs,
 * die ein Project-Repo mit dieser URL führen, und entfernt den Key (repos.md §2.11). Eine Bindung
 * des Nicks bleibt, ebenso ein Pfad, den schon ein anderer Nick bindet. Entschieden wird unter dem
 * Config-Lock auf dem frisch gelesenen Stand: Was ein anderer Prozess inzwischen gebunden oder
 * umgestellt hat, gilt. Ohne den Key liest sie nur die Datei; eine Config, die schon an etwas
 * anderem scheitert, bleibt bis zu ihrer Reparatur unverändert. `beforeLock` ist ein Testhaken
 * zwischen dem ersten Lesen und dem Lock.
 */
export async function migrateRepoPaths(
  homes: Homes,
  hooks: { beforeLock?: () => Promise<void> } = {},
): Promise<MigrationResult> {
  let result: MigrationResult = { unmatched: [], unresolvable: [] };
  const file = userConfigPath(homes.backeHome);
  const text = await readConfigText(file);
  if (text === undefined || !pending(text, file)) return result;
  await hooks.beforeLock?.();
  await updateUserConfig(homes.backeHome, async (cfg, live) => {
    const old = oldEntries(live);
    if (old === undefined) return [];
    const planned = await plan(homes, cfg, old);
    result = planned.result;
    return planned.edits;
  });
  return result;
}
