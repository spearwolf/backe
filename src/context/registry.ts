import type { Stats } from 'node:fs';
import { lstat, readlink, realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { compareCodeUnits } from '../core/compare.ts';
import { BackeError } from '../core/errors.ts';
import type { UserConfig } from '../core/schemas.ts';
import { normalizeRepoUrl } from '../core/url.ts';
import { fsFailure, isMissing } from '../store/files.ts';
import { type Homes, physicalPath } from './paths.ts';
import { m } from './registry.messages.ts';
import { type ConfigEdit, updateUserConfig } from './user-config.ts';

export type BacklogEntry = {
  name: string;
  remote?: string;
  user?: string;
  current: boolean;
};

/** Alle registrierten Backlogs nach Name sortiert; `current` markiert den Eintrag aus `cfg.current`. */
export function listBacklogs(cfg: UserConfig): BacklogEntry[] {
  return Object.entries(cfg.backlogs ?? {})
    .sort(([a], [b]) => compareCodeUnits(a, b))
    .map(([name, entry]) => ({
      name,
      ...(entry.remote === undefined ? {} : { remote: entry.remote }),
      ...(entry.user === undefined ? {} : { user: entry.user }),
      current: cfg.current === name,
    }));
}

/** Name des Backlogs mit dieser Remote (kanonischer Vergleich); `validation`, wenn `url` nicht normalisierbar ist. */
export function findBacklogByRemote(cfg: UserConfig, url: string): string | undefined {
  const wanted = normalizeRepoUrl(url);
  return Object.entries(cfg.backlogs ?? {}).find(
    ([, entry]) => entry.remote !== undefined && normalizeRepoUrl(entry.remote) === wanted,
  )?.[0];
}

/** `<BACKE_HOME>/backlogs/<backlog>`: die Arbeitskopie und Reste älterer Installationen. */
export function managedDir(homes: Homes, backlog: string): string {
  return join(homes.backeHome, 'backlogs', backlog);
}

/** Die Arbeitskopie des Backlogs auf diesem Host (repos.md §2.2). */
export function managedClonePath(homes: Homes, backlog: string): string {
  return join(managedDir(homes, backlog), 'clone');
}

const insideHome = (path: string, home: string) => path.startsWith(home + sep);

/**
 * `managedClonePath`, physisch geprüft (repos.md §2.2): Führt der Pfad über einen Symlink aus
 * `BACKE_HOME` hinaus, ist das `validation`. Jede Komponente unter `BACKE_HOME` wird per `lstat`
 * geprüft, damit auch ein Symlink ins Leere (dessen Ziel fehlt) nicht durchrutscht; ein solcher
 * zählt als Verlassen. Ein Symlink als `BACKE_HOME` selbst ist gültig.
 */
export async function checkedClonePath(homes: Homes, backlog: string): Promise<string> {
  const path = managedClonePath(homes, backlog);
  const home = await physicalPath(homes.backeHome);
  const outside = (target: string) =>
    new BackeError('validation', m.cloneOutsideHome(path, target, home), {
      hint: m.cloneOutsideHomeHint,
    });
  let current = home;
  for (const part of ['backlogs', backlog, 'clone']) {
    current = join(current, part);
    let info: Stats;
    try {
      info = await lstat(current);
    } catch (error) {
      if (isMissing(error)) return path;
      throw fsFailure(path, error);
    }
    if (!info.isSymbolicLink()) continue;
    try {
      current = await realpath(current);
    } catch (error) {
      if (isMissing(error)) throw outside(await readlink(current));
      throw fsFailure(path, error);
    }
    if (!insideHome(current, home)) throw outside(current);
  }
  return path;
}

/**
 * Liegt `path` physisch unter `<BACKE_HOME>/backlogs/` (repos.md §2.3)? Ein fehlender Rest zählt
 * nach seinem nächsten existierenden Vorfahren.
 */
export async function underBacklogsDir(homes: Homes, path: string): Promise<boolean> {
  const backlogs = join(await physicalPath(homes.backeHome), 'backlogs');
  return insideHome(await physicalPath(path), backlogs);
}

/** Führt `path` physisch aus `BACKE_HOME` hinaus? Nicht Auflösbares gilt als ja. */
export async function leavesHome(homes: Homes, path: string): Promise<boolean> {
  try {
    return !insideHome(await realpath(path), await physicalPath(homes.backeHome));
  } catch {
    return true;
  }
}

function unknownBacklog(name: string): BackeError {
  return new BackeError('not_found', m.backlogNotRegistered(name), {
    hint: 'backe backlog list',
  });
}

/** `conflict`, wenn `entry` neben der Config nicht eintragbar ist: andere Remote am Eintrag oder Remote unter anderem Namen. */
export function assertRegistrable(cfg: UserConfig, entry: { name: string; remote?: string }): void {
  const { name, remote } = entry;
  if (remote === undefined) return;
  const existing = cfg.backlogs?.[name];
  if (
    existing?.remote !== undefined &&
    normalizeRepoUrl(existing.remote) !== normalizeRepoUrl(remote)
  ) {
    throw new BackeError('conflict', m.backlogOtherRemote(name, existing.remote));
  }
  const other = findBacklogByRemote(cfg, remote);
  if (other !== undefined && other !== name) {
    throw new BackeError('conflict', m.remoteAlreadyRegistered(other));
  }
}

/** Legt `backlogs.<name>` an oder ergänzt ihn; alle Prüfungen laufen auf dem frisch gelesenen Stand. */
export async function registerBacklog(
  homes: Homes,
  entry: { name: string; remote?: string },
  opts: { dropLegacyPaths?: true } = {},
): Promise<UserConfig> {
  return (await registerBacklogTracked(homes, entry, opts)).config;
}

/**
 * Wie `registerBacklog`, liefert aber zusätzlich den Stand, den der Aufruf unter dem Config-Lock
 * vorgefunden hat: Was davor schon registriert oder gebunden war, ist nicht Sache eines Rollbacks.
 */
export async function registerBacklogTracked(
  homes: Homes,
  entry: { name: string; remote?: string },
  opts: { dropLegacyPaths?: true } = {},
): Promise<{ config: UserConfig; before: UserConfig }> {
  const { name, remote } = entry;
  let before: UserConfig = {};
  const drop = opts.dropLegacyPaths === undefined ? undefined : { allowLegacy: true as const };
  const config = await updateUserConfig(
    homes.backeHome,
    (cfg) => {
      before = cfg;
      const existing = cfg.backlogs?.[name];
      const edits: ConfigEdit[] = [];
      assertRegistrable(cfg, entry);
      if (remote !== undefined && existing?.remote === undefined) {
        edits.push({ path: ['backlogs', name, 'remote'], value: remote });
      }
      if (existing === undefined && edits.length === 0) {
        edits.push({ path: ['backlogs', name], value: {} });
      }
      if (cfg.current === undefined) edits.push({ path: ['current'], value: name });
      // Nur `backlog import` darf eine Config mit `path`/`paths` sehen; es entfernt beide Keys.
      if (drop !== undefined) {
        for (const key of ['path', 'paths'])
          edits.push({ path: ['backlogs', name, key], value: undefined });
      }
      return edits;
    },
    drop,
  );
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
