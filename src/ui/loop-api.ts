/**
 * Lese-Endpunkte der Backstube (ui.md §2.3.1): `GET …/loop` und `GET …/loop/journal` geben das
 * Lesemodell (backstube.md §2.14) unverändert aus, dasselbe JSON wie `backe loop status|log
 * --format json`. Die Engine lädt nur per `await import()`, damit das SQLite-Modul aus `cli.js`
 * draußen bleibt.
 */
import { existsSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import type { ResolvedContext } from '../context/resolve.ts';
import { BackeError } from '../core/errors.ts';
import type { BacklogSnapshot } from '../store/snapshot.ts';
import type { LoopJournalPageJson, LoopJson } from './api.ts';
import { sendJson } from './http.ts';
import { m } from './read-api.messages.ts';
import { JOURNAL_LIMIT_MAX, type ReadRoute } from './routes.ts';

const loadLoop = () => import('../loop/index.ts');

function noConfig(backlog: string): BackeError {
  return new BackeError('not_found', m.noLoopConfig(backlog), { hint: m.noLoopConfigHint });
}

/**
 * `GET …/loop`: Zustand wie `loop status`; ohne Loop-Config 404 `not_found`. Läuft für das Backlog
 * ein Live-Watcher, nimmt das Lesemodell dessen Snapshot (`snapshot`), statt das Backlog neu zu
 * laden (`ui.md` §2.4.1 Punkt 6).
 */
export async function sendLoop(
  res: ServerResponse,
  ctx: ResolvedContext,
  snapshot?: BacklogSnapshot,
  shift?: string,
): Promise<void> {
  const { readLoopState } = await loadLoop();
  const backlog = ctx.backlog.value;
  const state: LoopJson | undefined = await readLoopState({
    homes: ctx.homes,
    backlog,
    ctx,
    ...(snapshot === undefined ? {} : { snapshot }),
    ...(shift === undefined ? {} : { shift }),
  });
  if (state === undefined) throw noConfig(backlog);
  sendJson(res, 200, state);
}

/** `GET …/loop/journal`: eine Seite wie `loop log`, neueste zuerst; ohne Loop-Config 404. */
export async function sendLoopJournal(
  res: ServerResponse,
  ctx: ResolvedContext,
  route: Extract<ReadRoute, { kind: 'loop_journal' }>,
): Promise<void> {
  if (route.invalid !== undefined) {
    const { name, value } = route.invalid;
    throw new BackeError('usage', m.invalidQueryNumber(name, value), {
      hint: name === 'limit' ? m.limitTooLarge(JOURNAL_LIMIT_MAX) : m.positiveInteger,
    });
  }
  const { readJournalPage, loopPaths } = await loadLoop();
  const backlog = ctx.backlog.value;
  if (!existsSync(loopPaths(ctx.homes, backlog).config)) throw noConfig(backlog);
  const page: LoopJournalPageJson = readJournalPage({
    homes: ctx.homes,
    backlog,
    limit: route.limit,
    ...(route.issue === undefined ? {} : { issue: route.issue }),
    ...(route.before === undefined ? {} : { before: route.before }),
  });
  sendJson(res, 200, page);
}
