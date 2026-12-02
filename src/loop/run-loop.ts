/**
 * Die Schleife der Backstube (`backstube.md §2.9.3` »Wann ein Tick läuft«): Tick, dann schlafen bis
 * zum ersten Anlass — ein Commit einer Session in der Arbeitskopie (500 ms entprellt), Ende einer
 * Session (`engine.onExit`), ein ausdrücklicher Weckruf (`wakeup`, etwa das Ende eines Merge-Jobs)
 * oder `limits.tick_s` als Sicherheitsnetz.
 */
import { listCommits, resolveCommit } from '../git/history.ts';
import { parseCommitMessage, TRAILER_ACTOR } from '../git/message.ts';
import { type WatchFn, watchWorkingCopy } from '../services/watch.ts';
import { listRuns } from './db/tables.ts';
import type { Engine, TickResult } from './engine.ts';
import { journalFailed } from './journal.ts';
import { roles } from './rules/shared.ts';

/** Entprellung der Commits einer Session (`backstube.md §2.9.3`). */
export const SESSION_DEBOUNCE_MS = 500;

/** Wie viele Ticks in Folge ohne Wartezeit laufen, wenn jeder `again` meldet (Schutz vor Dauerlauf). */
export const MAX_IMMEDIATE_TICKS = 10;

export type LoopOptions = {
  /** Beendet die Schleife nach dem laufenden Tick (oder sofort, wenn sie wartet) und stoppt die Engine. */
  signal: AbortSignal;
  /** Testhaken: Ersatz für `fs.watch` der Watch auf die Arbeitskopie. */
  watch?: WatchFn;
  /** Testhaken: Die Schleife schläft ein; der Vergleich nach dem Tick ist dann schon gelaufen. */
  sleeping?: () => void;
  /** Endet die Schleife, wenn das Ergebnis eines Ticks passt. */
  until?: (result: TickResult) => boolean;
  /**
   * Der ausdrückliche Wecker für spätere Module: `runLoop` reicht `wake` hinein, und wer es
   * aufruft (Ende eines Merge-Jobs), lässt den nächsten Tick sofort laufen. Ein Aufruf während
   * eines Ticks zählt für den Tick danach. Die Rückgabe meldet den Wecker ab; sie läuft beim Ende.
   */
  wakeup?: (wake: () => void) => () => void;
};

/**
 * Weckt die Schleife, wenn eine Session in die Arbeitskopie schreibt: Jede Bewegung von `HEAD` (500
 * ms entprellt) und jedes Ende eines Ticks (`seen`) vergleicht `HEAD` mit dem zuletzt gesehenen
 * Stand. Weckt nur ein neuer Commit einer Session-Identität (`roles`), nicht einer von `backstube`
 * selbst oder einer, den der Sync des Ticks geholt hat; sonst folgte auf jeden Tick, der schreibt,
 * ein zweiter. Lesefehler kosten nur diesen Vergleich. `undefined` ohne Arbeitskopie.
 */
async function watchSessions(
  engine: Engine,
  wake: () => void,
  watch: WatchFn | undefined,
): Promise<{ seen(): Promise<void>; close(): void } | undefined> {
  const own = (await engine.deps.as('backstube')).backlog.root;
  if (own === undefined) return undefined;
  const sessions = roles(engine.deps.cfg);
  let known = await resolveCommit(own, 'HEAD').catch(() => undefined);
  let queue = Promise.resolve();
  const compare = async () => {
    const head = await resolveCommit(own, 'HEAD').catch(() => undefined);
    if (head === undefined || head === known) return;
    const from = known;
    known = head;
    const commits = await listCommits(own, { from, to: head }).catch(() => []);
    const actors = commits.map((c) => parseCommitMessage(c.message).trailers.get(TRAILER_ACTOR));
    if (actors.some((a) => a?.length === 1 && sessions.has(a[0] as string))) wake();
  };
  const seen = () => {
    queue = queue.then(compare, compare);
    return queue;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const watched = await watchWorkingCopy(own, watch === undefined ? {} : { watch }, {
    ref: () => {
      clearTimeout(timer);
      timer = setTimeout(() => void seen(), SESSION_DEBOUNCE_MS);
    },
    paths: () => {},
    sync: () => {},
  });
  return {
    seen,
    close() {
      clearTimeout(timer);
      watched.close();
    },
  };
}

/**
 * Läuft, bis `signal` abbricht, `until` passt oder ein Tick wirft. Am Ende, auch bei einem
 * Fehler, sind Watch und Listener abgemeldet und die Engine gestoppt; der Fehler des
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
      opts.sleeping?.();
      function done() {
        clearTimeout(timer);
        interrupt = undefined;
        resolve();
      }
      interrupt = done;
    });
  };

  const offs: (() => void)[] = [];
  let sessions: Awaited<ReturnType<typeof watchSessions>>;
  let failure: { error: unknown } | undefined;
  try {
    offs.push(engine.onExit(wake));
    if (opts.wakeup !== undefined) offs.push(opts.wakeup(wake));
    sessions = await watchSessions(engine, wake, opts.watch);

    let immediate = 0;
    while (!signal.aborted) {
      pending = false;
      const result = await engine.tick();
      await sessions?.seen();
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
  sessions?.close();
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
 * und jeder Merge-Job dieser Instanz geendet hat. Sonst endete mit dem Prozess auch die Session,
 * die der Durchlauf gerade gestartet hat, und ein Cron-Aufruf startete sie jedes Mal neu (Regel
 * 2.8, ohne Fehlversuch); ein Merge-Job bräche `stop` jedes Mal vor dem Veröffentlichen ab. Erreicht eine Session `started_at + limits.phase_timeout_min`, folgt genau dann
 * ein Tick ohne Dispatch (`dispatch: false`): Regel 2.7 bucht den Timeout und beendet genau diese
 * Session, die übrigen laufen weiter, und keine neue startet. Sonst läuft während des Wartens kein
 * Tick; die beendeten Runs schließt der nächste `tick` oder `run`. So endet `tick` spätestens
 * `phase_timeout_min` nach seinem Durchlauf. `onPass` bekommt das Ergebnis des Durchlaufs vor dem
 * Warten. Bricht `signal` ab, stoppt die Engine wie sonst und beendet, was noch läuft.
 */
export async function tickOnce(
  engine: Engine,
  opts: { signal?: AbortSignal; onPass?: (result: TickResult) => void } = {},
): Promise<TickResult> {
  try {
    const result = await engine.tick();
    opts.onPass?.(result);
    await awaitSessions(engine, opts.signal);
    await untilAborted(engine.jobs(), opts.signal);
    return result;
  } finally {
    await engine.stop();
  }
}

/** Wartet auf `p`, höchstens bis `signal` abbricht; `stop` bricht dann ab, was noch läuft. */
async function untilAborted(p: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  if (signal === undefined) return p;
  if (signal.aborted) return;
  let onAbort: () => void = () => {};
  const aborted = new Promise<void>((resolve) => {
    onAbort = () => resolve();
  });
  signal.addEventListener('abort', onAbort);
  try {
    await Promise.race([p, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Eigene Sessions laufender Runs, die noch leben, samt Frist nach `limits.phase_timeout_min`.
 * Modul 5 muss hier Rückfrage-Sessions auslassen, sobald es sie als solche kennzeichnet.
 */
async function liveSessions(
  engine: Engine,
  ended: Set<string>,
): Promise<{ handle: string; deadline: number }[]> {
  const { deps } = engine;
  const own = new Set(
    (await Promise.all(Object.values(deps.runtimes).map((r) => r?.list() ?? []))).flat(),
  );
  const limitMs = deps.cfg.limits.phase_timeout_min * 60_000;
  return listRuns(deps.db, { status: ['running'] }).flatMap((run) =>
    run.handle !== null && own.has(run.handle) && !ended.has(run.handle)
      ? [{ handle: run.handle, deadline: Date.parse(run.started_at) + limitMs }]
      : [],
  );
}

/**
 * Wartet auf das Ende der eigenen Sessions; Ereignisse statt Abfragen. Ist eine Frist erreicht,
 * tickt es einmal ohne Dispatch (Regel 2.7) und wartet auf die übrigen. Lebt eine Session nach dem
 * Tick zu ihrer Frist noch (eine Phase, die Regel 2.7 nicht beendet), endet das Warten, und `stop`
 * beendet den Rest. Wirft dieser Tick, steht der Fehler im Journal, und er wird gleich wiederholt;
 * erst ein zweiter Fehler in Folge beendet das Warten.
 */
async function awaitSessions(engine: Engine, signal: AbortSignal | undefined): Promise<void> {
  const { deps } = engine;
  const ended = new Set<string>();
  const ticked = new Set<string>();
  let failures = 0;
  let wake: (() => void) | undefined;
  // Vor `list()` angemeldet: Ein Ende dazwischen ginge sonst verloren.
  const off = engine.onExit((handle) => {
    ended.add(handle);
    wake?.();
  });
  try {
    for (;;) {
      if (signal?.aborted === true) return;
      const open = await liveSessions(engine, ended);
      if (open.length === 0) return;
      const now = deps.now().getTime();
      const due = open.filter((s) => s.deadline <= now);
      if (due.length > 0) {
        if (due.some((s) => ticked.has(s.handle))) return;
        try {
          await engine.tick({ dispatch: false });
          failures = 0;
          for (const s of due) ticked.add(s.handle);
        } catch (error) {
          failures += 1;
          journalFailed(
            deps.db,
            { tick: deps.tick, action: 'tick', rule: 'recovery' },
            error,
            deps.now,
          );
          if (failures >= 2) return;
        }
        continue;
      }
      const next = Math.min(...open.map((s) => s.deadline));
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
