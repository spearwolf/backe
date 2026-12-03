import { join } from 'node:path';
import { compareCodeUnits } from '../core/compare.ts';
import { BackeError } from '../core/errors.ts';
import type { UserConfig } from '../core/schemas.ts';
import { normalizeRepoUrl } from '../core/url.ts';
import { expandPath, type Homes } from './paths.ts';
import { m } from './registry.messages.ts';
import { type ConfigEdit, updateUserConfig, userConfigPath } from './user-config.ts';

export type BacklogEntry = {
  name: string;
  remote?: string;
  user?: string;
  current: boolean;
  /** Gebundene Arbeitskopie (`backlog add`), wie sie in der Config steht. */
  path?: string;
};

/** Alle registrierten Backlogs nach Name sortiert; `current` markiert den Eintrag aus `cfg.current`. */
export function listBacklogs(cfg: UserConfig): BacklogEntry[] {
  return Object.entries(cfg.backlogs ?? {})
    .sort(([a], [b]) => compareCodeUnits(a, b))
    .map(([name, entry]) => {
      const path = entry.path ?? Object.values(entry.paths ?? {})[0];
      return {
        name,
        ...(entry.remote === undefined ? {} : { remote: entry.remote }),
        ...(entry.user === undefined ? {} : { user: entry.user }),
        current: cfg.current === name,
        ...(path === undefined ? {} : { path }),
      };
    });
}

/** Name des Backlogs mit dieser Remote (kanonischer Vergleich); `validation`, wenn `url` nicht normalisierbar ist. */
export function findBacklogByRemote(cfg: UserConfig, url: string): string | undefined {
  const wanted = normalizeRepoUrl(url);
  return Object.entries(cfg.backlogs ?? {}).find(
    ([, entry]) => entry.remote !== undefined && normalizeRepoUrl(entry.remote) === wanted,
  )?.[0];
}

/**
 * `<BACKE_HOME>/backlogs/<backlog>`: die verwaltete Arbeitskopie und Reste älterer Installationen.
 */
export function managedDir(homes: Homes, backlog: string): string {
  return join(homes.backeHome, 'backlogs', backlog);
}

/** Die verwaltete Arbeitskopie des Backlogs auf diesem Host (backe.md §2.16.1). */
export function managedClonePath(homes: Homes, backlog: string): string {
  return join(managedDir(homes, backlog), 'clone');
}

/**
 * Der gebundene Pfad aus der Config, expandiert (`~` → Home, relativ → `backeHome`): `path`, sonst
 * die ältere Form `paths` je Handle, solange alle Einträge denselben Pfad nennen.
 */
export function boundPath(cfg: UserConfig, homes: Homes, backlog: string): string | undefined {
  const entry = cfg.backlogs?.[backlog];
  const expand = (p: string) => expandPath(p, { home: homes.home, base: homes.backeHome });
  if (entry?.path !== undefined) return expand(entry.path);
  const legacy = [...new Set(Object.values(entry?.paths ?? {}).map(expand))];
  if (legacy.length > 1) {
    throw new BackeError('conflict', m.severalBoundPaths(backlog, legacy), {
      hint: m.severalBoundPathsHint(backlog),
    });
  }
  return legacy[0];
}

/** Die Arbeitskopie des Backlogs auf diesem Host: der gebundene Pfad, sonst die verwaltete. */
export function workingCopyPath(cfg: UserConfig, homes: Homes, backlog: string): string {
  return boundPath(cfg, homes, backlog) ?? managedClonePath(homes, backlog);
}

function unknownBacklog(name: string): BackeError {
  return new BackeError('not_found', m.backlogNotRegistered(name), {
    hint: 'backe backlog list',
  });
}

/** Legt `backlogs.<name>` an oder ergänzt ihn; alle Prüfungen laufen auf dem frisch gelesenen Stand. */
export async function registerBacklog(
  homes: Homes,
  entry: { name: string; remote?: string; path?: string },
): Promise<UserConfig> {
  return (await registerBacklogTracked(homes, entry)).config;
}

/**
 * Wie `registerBacklog`, liefert aber zusätzlich den Stand, den der Aufruf unter dem Config-Lock
 * vorgefunden hat: Was davor schon registriert oder gebunden war, ist nicht Sache eines Rollbacks.
 */
export async function registerBacklogTracked(
  homes: Homes,
  entry: { name: string; remote?: string; path?: string },
): Promise<{ config: UserConfig; before: UserConfig }> {
  const { name, remote, path } = entry;
  let before: UserConfig = {};
  const config = await updateUserConfig(homes.backeHome, (cfg) => {
    before = cfg;
    const existing = cfg.backlogs?.[name];
    const edits: ConfigEdit[] = [];
    if (remote !== undefined) {
      const canonical = normalizeRepoUrl(remote);
      if (existing?.remote !== undefined && normalizeRepoUrl(existing.remote) !== canonical) {
        throw new BackeError('conflict', m.backlogOtherRemote(name, existing.remote));
      }
      const other = findBacklogByRemote(cfg, remote);
      if (other !== undefined && other !== name) {
        throw new BackeError('conflict', m.remoteAlreadyRegistered(other));
      }
      if (existing?.remote === undefined)
        edits.push({ path: ['backlogs', name, 'remote'], value: remote });
    }
    if (path !== undefined) {
      const bound = boundPath(cfg, homes, name);
      const expanded = expandPath(path, { home: homes.home, base: homes.backeHome });
      if (bound !== undefined && bound !== expanded) {
        throw new BackeError('conflict', m.alreadyBound(name, bound), {
          hint: m.alreadyBoundHint(name, userConfigPath(homes.backeHome)),
        });
      }
      if (bound === undefined) edits.push({ path: ['backlogs', name, 'path'], value: path });
    }
    if (existing === undefined && edits.length === 0) {
      edits.push({ path: ['backlogs', name], value: {} });
    }
    if (cfg.current === undefined) edits.push({ path: ['current'], value: name });
    return edits;
  });
  return { config, before };
}

export async function useBacklog(homes: Homes, name: string): Promise<UserConfig> {
  return updateUserConfig(homes.backeHome, (cfg) => {
    if (cfg.backlogs?.[name] === undefined) throw unknownBacklog(name);
    return [{ path: ['current'], value: name }];
  });
}

/** Entfernt nur den Registry-Eintrag; Identitäten und Dateien bleiben (Löschen ist `--purge`). */
export async function unregisterBacklog(
  homes: Homes,
  name: string,
): Promise<{ config: UserConfig; managedDir: string }> {
  const config = await updateUserConfig(homes.backeHome, (cfg) => {
    if (cfg.backlogs?.[name] === undefined) throw unknownBacklog(name);
    const edits: ConfigEdit[] = [{ path: ['backlogs', name], value: undefined }];
    if (cfg.current === name) edits.push({ path: ['current'], value: undefined });
    return edits;
  });
  return { config, managedDir: managedDir(homes, name) };
}

export async function setIdentity(
  homes: Homes,
  backlog: string,
  handle: string,
  key: string,
): Promise<UserConfig> {
  return updateUserConfig(homes.backeHome, () => [
    { path: ['identities', backlog, handle, 'key'], value: key },
  ]);
}
