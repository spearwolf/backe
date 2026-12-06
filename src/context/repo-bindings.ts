/**
 * Bindungen der Project-Repos auf diesem Host (repos.md §2.4, §2.8): je Backlog in der User-Config
 * `backlogs.<backlog>.repos`, Nick → Wurzel des Clones. Je Backlog hat ein Nick höchstens einen
 * Pfad und ein Pfad höchstens einen Nick; eine Bindung auf einen fehlenden Pfad zählt als ungebunden.
 */
import { realpathSync } from 'node:fs';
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

/**
 * Wie es um den Pfad einer Bindung steht (repos.md §2.4), eine Regel für alle Stellen: `missing`
 * nur, wenn es ihn nicht gibt (`ENOENT`, `ENOTDIR`); dann zählt der Nick als ungebunden. Lässt er
 * sich nicht prüfen (etwa `EACCES`), ist er `unreadable` mit dem Code und zählt als vorhanden;
 * sonst `present` mit dem physischen Pfad.
 */
export type BindingTarget =
  | { kind: 'present'; physical: string }
  | { kind: 'missing' }
  | { kind: 'unreadable'; code: string };

export function bindingTarget(path: string): BindingTarget {
  try {
    return { kind: 'present', physical: realpathSync(path) };
  } catch (error) {
    if (isMissing(error)) return { kind: 'missing' };
    return { kind: 'unreadable', code: (error as NodeJS.ErrnoException).code ?? String(error) };
  }
}

/** Physischer Pfad, oder `undefined`, wenn er sich nicht auflösen lässt. */
function real(path: string): string | undefined {
  const target = bindingTarget(path);
  return target.kind === 'present' ? target.physical : undefined;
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
 * Der gebundene Pfad von `nick`, außer er fehlt (`bindingTarget`): Lässt er sich nur nicht
 * prüfen, bleibt er gebunden; `repo where` meldet ihn als `validation`, `repo check` als Fehler.
 */
export async function bindingOf(
  cfg: UserConfig,
  homes: Homes,
  backlog: string,
  nick: string,
): Promise<string | undefined> {
  const path = repoBindings(cfg, homes, backlog).get(nick);
  return path === undefined || bindingTarget(path).kind === 'missing' ? undefined : path;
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
  // Nur eine Bindung auf einen fehlenden Pfad zählt als ungebunden (repos.md §2.4); eine, die
  // sich nicht prüfen lässt, ist vorhanden und gleich nur, wenn sie wörtlich `path` nennt.
  const target = current === undefined ? undefined : bindingTarget(current);
  if (current === undefined || target?.kind === 'missing') return 'bound';
  if ((target?.kind === 'present' ? target.physical : current) === path) return 'unchanged';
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
