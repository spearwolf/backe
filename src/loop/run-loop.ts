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
