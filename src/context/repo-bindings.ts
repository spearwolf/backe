/**
 * Bindungen der Project-Repos auf diesem Host (repos.md §2.4, §2.8): je Backlog in der User-Config
 * `backlogs.<backlog>.repos`, Nick → Wurzel des Clones. Je Backlog hat ein Nick höchstens einen
 * Pfad und ein Pfad höchstens einen Nick; eine Bindung auf einen fehlenden Pfad zählt als ungebunden.
 */
import { realpathSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { BackeError } from '../core/errors.ts';
import type { UserConfig } from '../core/schemas.ts';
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

/** Der gebundene Pfad von `nick`, nur wenn es ihn gibt. */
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
    return path;
  } catch {
    return undefined;
  }
}

/**
 * Bindet `nick` an `root`, geschrieben als absoluter physischer Pfad. Ist ein anderer Nick an
 * `root` gebunden, ist das `conflict`; bindet `nick` schon einen anderen existierenden Pfad, ohne
 * `force` ebenso. Eine Bindung auf einen fehlenden Pfad wird ohne `force` ersetzt.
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
    if (current !== undefined) {
      const target = real(current);
      if (target === path) {
        result = 'unchanged';
        return [];
      }
      if (target !== undefined && opts.force !== true) {
        throw new BackeError('conflict', m.nickBoundElsewhere(nick, current), {
          hint: m.setHint(backlog, nick),
        });
      }
      result = 'rebound';
    }
    return [{ path: ['backlogs', backlog, 'repos', nick], value: path }];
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
