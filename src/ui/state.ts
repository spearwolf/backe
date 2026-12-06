/** Gesamtzustand eines Backlogs für `GET /api/b/<b>/state` (ui.md §2.3.1). */
import { join } from 'node:path';
import { bindingOf, repoBindings } from '../context/repo-bindings.ts';
import { type ResolvedContext, requireWriter } from '../context/resolve.ts';
import { BackeError } from '../core/errors.ts';
import { resolveCommit } from '../git/history.ts';
import { syncStatus } from '../services/background.ts';
import { contextInfo } from '../services/context-info.ts';
import { openSnapshot, requireRoot } from '../services/read.ts';
import { contextJson, syncStatusJson } from '../services/views.ts';
import { exists } from '../store/files.ts';
import { BACKLOG_CONFIG } from '../store/layout.ts';
import type { StateJson } from './api.ts';
import { entityLists } from './delta.ts';

export { userJson } from './delta.ts';

/** Ob der Host schon eine Arbeitskopie des Backlogs hat (dann gibt es einen Sync-Zustand). */
export async function hasOwnCopy(ctx: ResolvedContext): Promise<boolean> {
  return exists(join(ctx.backlog.workingCopy, BACKLOG_CONFIG));
}

/** JSON von `sync status` der eigenen Arbeitskopie; ohne eine `null`. */
export async function syncJson(ctx: ResolvedContext): Promise<Record<string, unknown> | null> {
  return (await hasOwnCopy(ctx)) ? syncStatusJson(await syncStatus(ctx)) : null;
}

/**
 * Nick → vorhandener Pfad der Bindungen des Backlogs, nur wenn die UI mit Schreibrecht läuft
 * (repos.md §2.10); sonst `undefined`. Eine Bindung auf einen fehlenden Pfad zählt als ungebunden.
 */
export async function uiBindings(ctx: ResolvedContext): Promise<Map<string, string> | undefined> {
  try {
    requireWriter(ctx);
  } catch (err) {
    if (err instanceof BackeError) return undefined;
    throw err;
  }
  const { userConfig, homes, backlog } = ctx;
  const found = new Map<string, string>();
  for (const nick of repoBindings(userConfig, homes, backlog.value).keys()) {
    const path = await bindingOf(userConfig, homes, backlog.value, nick);
    if (path !== undefined) found.set(nick, path);
  }
  return found;
}

/**
 * Metadaten aller Entitäten ohne Issue-Bodies. `rev` liest der Aufrufer, bevor der Zustand geladen
 * wird: So ist der Zustand mindestens so neu wie `rev` (ui.md §2.4.3).
 */
export async function stateJson(ctx: ResolvedContext, rev = 0): Promise<StateJson> {
  // `head` vor dem Snapshot: Der Zustand ist dann mindestens so neu wie `head`.
  const head = await resolveCommit(requireRoot(ctx), 'HEAD');
  const { snapshot: s } = await openSnapshot(ctx);
  return {
    rev,
    head,
    context: contextJson(await contextInfo(ctx)),
    ...entityLists(s, { bindings: await uiBindings(ctx) }),
    problems: s.problems,
    sync: await syncJson(ctx),
  };
}
