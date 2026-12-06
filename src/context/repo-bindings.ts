/**
 * Bindungen der Project-Repos auf diesem Host (repos.md §2.4, §2.8): je Backlog in der User-Config
 * `backlogs.<backlog>.repos`, Nick → Wurzel des Clones. Je Backlog hat ein Nick höchstens einen
 * Pfad und ein Pfad höchstens einen Nick; eine Bindung auf einen fehlenden Pfad zählt als ungebunden.
 */
import { realpathSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { BackeError } from '../core/errors.ts';
import type { UserConfig } from '../core/schemas.ts';
import { isMissing } from '../store/files.ts';
import { expandPath, type Homes, physicalPath } from './paths.ts';
import { m } from './repo-bindings.messages.ts';
import { updateUserConfig } from './user-config.ts';

/** Nick → Pfad je Bindung von `backlog`; `~` gegen das Home, relative Pfade gegen `BACKE_HOME`. */
export function repoBindings(cfg: UserConfig, homes: Homes, backlog: string): Map<string, string> {
  const base = { home: homes.home, base: homes.backeHome };
  return new Map(
    Object.entries(cfg.backlogs?.[backlog]?.repos ?? {}).map(([nick, path]) => [
      nick,
      expandPath(path, base),
    ]),
  );
}

/** Physischer Pfad, oder `undefined`, wenn es ihn nicht gibt oder er sich nicht auflösen lässt. */
function real(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

/** Der Nick, dessen Bindung physisch auf `root` zeigt. */
export function boundNick(
  cfg: UserConfig,
  homes: Homes,
  backlog: string,
  root: string,
): string | undefined {
  const wanted = real(root) ?? root;
  for (const [nick, path] of repoBindings(cfg, homes, backlog)) {
    if (real(path) === wanted) return nick;
  }
  return undefined;
}

/**
 * Der gebundene Pfad von `nick`, außer es gibt ihn nicht (`ENOENT`, `ENOTDIR`): Nur dann zählt der
 * Nick als ungebunden (repos.md §2.4). Lässt sich der Pfad nur nicht durchsuchen (etwa `EACCES`),
 * bleibt er gebunden; `repo where` meldet ihn als `validation`, `repo check` als Fehler.
 */
export async function bindingOf(
  cfg: UserConfig,
  homes: Homes,
  backlog: string,
  nick: string,
): Promise<string | undefined> {
  const path = repoBindings(cfg, homes, backlog).get(nick);
  if (path === undefined) return undefined;
  try {
    await stat(path);
  } catch (error) {
    if (isMissing(error)) return undefined;
  }
  return path;
}

/**
 * Was `bindRepo` täte, nur lesend: Ergebnis oder der `BackeError` des Konflikts. `path` ist der
 * physische Pfad der Wurzel. So lässt sich vor einem Commit prüfen, was danach nicht mehr scheitern soll.
 */
export function planBinding(
  cfg: UserConfig,
  homes: Homes,
  backlog: string,
  nick: string,
  path: string,
  force: boolean,
): 'bound' | 'unchanged' | 'rebound' {
  if (cfg.backlogs?.[backlog] === undefined) {
    throw new BackeError('not_found', m.backlogNotRegistered(backlog), {
      hint: 'backe backlog list',
    });
  }
  const other = boundNick(cfg, homes, backlog, path);
  if (other !== undefined && other !== nick) {
    throw new BackeError('conflict', m.pathBoundToOther(path, other), {
      hint: m.unsetHint(backlog, other),
    });
  }
  const current = repoBindings(cfg, homes, backlog).get(nick);
  // Eine Bindung auf einen fehlenden Pfad zählt als ungebunden (repos.md §2.4).
  const target = current === undefined ? undefined : real(current);
  if (current === undefined || target === undefined) return 'bound';
  if (target === path) return 'unchanged';
  if (!force) {
    throw new BackeError('conflict', m.nickBoundElsewhere(nick, current), {
      hint: m.setHint(backlog, nick),
    });
  }
  return 'rebound';
}

/**
 * Bindet `nick` an `root`, geschrieben als absoluter physischer Pfad. Ist ein anderer Nick an
 * `root` gebunden, ist das `conflict`; bindet `nick` schon einen anderen existierenden Pfad, ohne
 * `force` ebenso. Eine Bindung auf einen fehlenden Pfad wird ohne `force` ersetzt (`bound`).
 */
export async function bindRepo(
  homes: Homes,
  backlog: string,
  nick: string,
  root: string,
  opts: { force?: boolean } = {},
): Promise<'bound' | 'unchanged' | 'rebound'> {
  const path = await physicalPath(root);
  let result: 'bound' | 'unchanged' | 'rebound' = 'bound';
  await updateUserConfig(homes.backeHome, (cfg) => {
    result = planBinding(cfg, homes, backlog, nick, path, opts.force === true);
    return result === 'unchanged'
      ? []
      : [{ path: ['backlogs', backlog, 'repos', nick], value: path }];
  });
  return result;
}

/** Entfernt die Bindung von `nick`; ohne Bindung ein No-op. */
export async function unbindRepo(homes: Homes, backlog: string, nick: string): Promise<void> {
  await updateUserConfig(homes.backeHome, (cfg) =>
    cfg.backlogs?.[backlog]?.repos?.[nick] === undefined
      ? []
      : [{ path: ['backlogs', backlog, 'repos', nick], value: undefined }],
  );
}
