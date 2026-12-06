/**
 * Umstellung bestehender Hosts (repos.md §2.11): Der top-level-Key `repos` der User-Config
 * (kanonische URL → Pfad) wird zu Bindungen je Backlog (repos.md §2.4).
 */
import { findNodeAtLocation, getNodeValue, type ParseError, parseTree } from 'jsonc-parser';
import { expandPath, type Homes, physicalPath } from '../context/paths.ts';
import { managedClonePath } from '../context/registry.ts';
import { boundNick } from '../context/repo-bindings.ts';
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

/** Die alten Einträge `kanonische URL → Pfad`, wenn die Config sie noch trägt und sonst gültig ist. */
function oldEntries(
  text: string,
  file: string,
): { cfg: UserConfig; old: [string, string][] } | undefined {
  const errors: ParseError[] = [];
  const root = parseTree(text, errors);
  const node = root === undefined ? undefined : findNodeAtLocation(root, ['repos']);
  if (errors.length > 0 || node === undefined) return undefined;
  let cfg: UserConfig;
  try {
    cfg = parseUserConfigText(text, file);
  } catch {
    // Kaputt oder mit `backlogs.<n>.path`: Erst muss die Config repariert bzw. das Backlog
    // importiert sein, sonst fände die Umstellung dessen Project-Repos nicht.
    return undefined;
  }
  const value: unknown = getNodeValue(node);
  const old = Object.entries(typeof value === 'object' && value !== null ? value : {}).filter(
    (e): e is [string, string] => typeof e[1] === 'string',
  );
  return { cfg, old };
}

/** Kanonische URL → Nick der Project-Repos des Backlogs, gelesen aus seiner Arbeitskopie. */
async function nicksByUrl(homes: Homes, backlog: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const [nick, { data }] of await loadRepoRegistry(managedClonePath(homes, backlog))) {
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

/**
 * Überträgt jeden Eintrag des top-level-Keys `repos` in die Bindungen aller registrierten Backlogs,
 * die ein Project-Repo mit dieser URL führen, und entfernt den Key; eine vorhandene Bindung des
 * Nicks oder des Pfads bleibt. Gibt die kanonischen URLs zurück, die kein Backlog kennt oder deren
 * Pfad sich nicht auflösen lässt. Ohne den Key liest sie nur die Datei; eine Config, die schon an
 * etwas anderem scheitert, bleibt bis zu ihrer Reparatur unverändert.
 */
export async function migrateRepoPaths(homes: Homes): Promise<string[]> {
  const file = userConfigPath(homes.backeHome);
  const text = await readConfigText(file);
  const found = text === undefined ? undefined : oldEntries(text, file);
  if (found === undefined) return [];
  const { cfg, old } = found;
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
  const dropped: string[] = [];
  for (const [canonical, value] of old) {
    const path = await oldPath(homes, value);
    const matching = targets.filter((t) => t.nicks.has(canonical));
    if (path === undefined || matching.length === 0) {
      dropped.push(canonical);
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
  await updateUserConfig(homes.backeHome, () => edits);
  return dropped.sort(compareCodeUnits);
}
