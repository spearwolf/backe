/**
 * Die Schleife der Backstube (`backstube.md §2.9.3` »Wann ein Tick läuft«): Tick, dann schlafen bis
 * zum ersten Anlass — Bewegung bei den Nachbarn der Arbeitskopie von `backstube` (wie in `backe ui`,
 * 500 ms entprellt), Ende einer Session (`engine.onExit`), ein ausdrücklicher Weckruf (`wakeup`,
 * etwa das Ende eines Merge-Jobs) oder `limits.tick_s` als Sicherheitsnetz.
 */
import { join } from 'node:path';
import { type NeighborOptions, NeighborWatch } from '../services/neighbors.ts';
import type { WatchFn } from '../services/watch.ts';
import { requireHeadConfig } from '../services/write.ts';
import { listRuns } from './db/tables.ts';
import type { Engine, TickResult } from './engine.ts';

/** Entprellung der Nachbar-Bewegung (`backstube.md §2.9.3`). */
export const NEIGHBOR_DEBOUNCE_MS = 500;

/** Wie viele Ticks in Folge ohne Wartezeit laufen, wenn jeder `again` meldet (Schutz vor Dauerlauf). */
export const MAX_IMMEDIATE_TICKS = 10;

export type LoopOptions = {
  /** Beendet die Schleife nach dem laufenden Tick (oder sofort, wenn sie wartet) und stoppt die Engine. */
  signal: AbortSignal;
  /** Testhaken: Ersatz für `fs.watch` der Nachbar-Watch. */
  watch?: WatchFn;
  /** Endet die Schleife, wenn das Ergebnis eines Ticks passt. */
  until?: (result: TickResult) => boolean;
  /**
   * Der ausdrückliche Wecker für spätere Module: `runLoop` reicht `wake` hinein, und wer es
   * aufruft (Ende eines Merge-Jobs), lässt den nächsten Tick sofort laufen. Ein Aufruf während
   * eines Ticks zählt für den Tick danach. Die Rückgabe meldet den Wecker ab; sie läuft beim Ende.
   */
  wakeup?: (wake: () => void) => () => void;
};

/** Optionen der Nachbar-Watch aus dem Kontext von `backstube`; `undefined` ohne Arbeitskopie. */
async function neighborOptions(
  engine: Engine,
  onMove: () => void,
  watch: WatchFn | undefined,
): Promise<NeighborOptions | undefined> {
  const ctx = await engine.deps.as('backstube');
  const own = ctx.backlog.root;
  if (own === undefined) return undefined;
  const { remote, branch } = (await requireHeadConfig(own)).sync;
  return {
    backlogDir: join(ctx.homes.backeHome, 'backlogs', ctx.backlog.value),
    own,
    remote,
    branch,
    debounceMs: NEIGHBOR_DEBOUNCE_MS,
    ...(watch === undefined ? {} : { watch }),
    onMove,
  };
}

/**
 * Läuft, bis `signal` abbricht, `until` passt oder ein Tick wirft. Am Ende, auch bei einem
 * Fehler, sind Nachbar-Watch und Listener abgemeldet und die Engine gestoppt; der Fehler des
 * Ticks geht vor einem des Stoppens nach außen.
 */
export async function runLoop(engine: Engine, opts: LoopOptions): Promise<void> {
  const { signal } = opts;
  const waitMs = engine.deps.cfg.limits.tick_s * 1000;
  let pending = false;
  let interrupt: (() => void) | undefined;
  const wake = () => {
    pending = true;
    interrupt?.();
  };
  const onAbort = () => interrupt?.();
  signal.addEventListener('abort', onAbort);

  const sleep = (): Promise<void> => {
    if (pending || signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(done, waitMs);
      function done() {
        clearTimeout(timer);
        interrupt = undefined;
        resolve();
      }
      interrupt = done;
    });
  };

  const offs: (() => void)[] = [];
  let neighbors: NeighborWatch | undefined;
  let failure: { error: unknown } | undefined;
  try {
    offs.push(engine.onExit(wake));
    if (opts.wakeup !== undefined) offs.push(opts.wakeup(wake));
    const nw = await neighborOptions(engine, wake, opts.watch);
    if (nw !== undefined) neighbors = await NeighborWatch.start(nw);

    let immediate = 0;
    while (!signal.aborted) {
      pending = false;
      const result = await engine.tick();
      if (opts.until?.(result) === true || signal.aborted) break;
      if (result.again && immediate < MAX_IMMEDIATE_TICKS) {
        immediate += 1;
        continue;
      }
      immediate = 0;
      await sleep();
    }
  } catch (error) {
    failure = { error };
  }
  signal.removeEventListener('abort', onAbort);
  for (const off of offs) off();
  try {
    await neighbors?.close();
  } catch (error) {
    failure ??= { error };
  }
  try {
    await engine.stop();
  } catch (error) {
    failure ??= { error };
  }
  if (failure !== undefined) throw failure.error;
}

/** Größte Frist, die `setTimeout` hält (2³¹ − 1 ms); längere Wartezeiten laufen in Runden. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * `backe loop tick` (`backstube.md §2.13`): genau ein Durchlauf, danach warten, bis jede Session
 * dieser Instanz geendet hat, längstens bis `started_at + limits.phase_timeout_min` ihres Runs.
 * Ist diese Grenze für eine Session erreicht oder bricht `signal` ab, stoppt die Engine wie sonst
 * und beendet, was noch läuft. Sonst endete mit dem Prozess auch die Session, die der Durchlauf
 * gerade gestartet hat, und ein Cron-Aufruf startete sie jedes Mal neu (Regel 2.8). Während des
 * Wartens läuft kein weiterer Tick: Die beendeten Runs schließt der nächste `tick` oder `run`.
 */
export async function tickOnce(
  engine: Engine,
  opts: { signal?: AbortSignal } = {},
): Promise<TickResult> {
  try {
    const result = await engine.tick();
    await awaitSessions(engine, opts.signal);
    return result;
  } finally {
    await engine.stop();
  }
}

/** Wartet auf das Ende der eigenen Sessions laufender Runs; Ereignisse statt Abfragen. */
async function awaitSessions(engine: Engine, signal: AbortSignal | undefined): Promise<void> {
  const { deps } = engine;
  const ended = new Set<string>();
  let wake: (() => void) | undefined;
  // Vor `list()` angemeldet: Ein Ende dazwischen ginge sonst verloren.
  const off = engine.onExit((handle) => {
    ended.add(handle);
    wake?.();
  });
  try {
    const own = new Set(
      (await Promise.all(Object.values(deps.runtimes).map((r) => r?.list() ?? []))).flat(),
    );
    const limitMs = deps.cfg.limits.phase_timeout_min * 60_000;
    const waiting = listRuns(deps.db, { status: ['running'] }).flatMap((run) =>
      run.handle !== null && own.has(run.handle)
        ? [{ handle: run.handle, deadline: Date.parse(run.started_at) + limitMs }]
        : [],
    );
    for (;;) {
      const open = waiting.filter((w) => !ended.has(w.handle));
      if (open.length === 0 || signal?.aborted === true) return;
      const now = deps.now().getTime();
      const next = Math.min(...open.map((w) => w.deadline));
      if (next <= now) return;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, Math.min(next - now, MAX_TIMER_MS));
        signal?.addEventListener('abort', done);
        function done() {
          clearTimeout(timer);
          signal?.removeEventListener('abort', done);
          wake = undefined;
          resolve();
        }
        wake = done;
      });
    }
  } finally {
    off();
  }
}
