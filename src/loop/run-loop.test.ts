import { writeOp } from '../../test/helpers/context.ts';
import { loopFixture } from '../../test/helpers/loop.ts';
import { fakeWatcher } from '../../test/helpers/watch.ts';
import type { Engine, TickResult } from './engine.ts';
import { MAX_IMMEDIATE_TICKS, runLoop, SESSION_DEBOUNCE_MS } from './run-loop.ts';

const TICK_S = 60;
const TICK_MS = TICK_S * 1000;

type Stub = {
  engine: Engine;
  ticks: number;
  stops: number;
  /** Reihenfolge der Ereignisse `tick:<n>` und `stop`. */
  log: string[];
  /** Listener, die gerade an `onExit` hängen. */
  exits: Set<(handle: string) => void>;
  exit(): void;
};

/** Engine, deren Tick der Test steuert; ohne Arbeitskopie, also ohne Watch. */
function stubEngine(
  tick: (n: number) => TickResult | Promise<TickResult> = (n) => ({
    tick: n,
    actions: [],
    done: [],
    again: false,
  }),
  stop: () => Promise<void> = async () => {},
): Stub {
  const s: Stub = {
    ticks: 0,
    stops: 0,
    log: [],
    exits: new Set(),
    exit: () => {
      for (const l of [...s.exits]) l('bs-w1');
    },
    engine: {
      deps: {
        cfg: { limits: { tick_s: TICK_S } },
        as: async () => ({ backlog: { root: undefined } }),
      },
      async tick() {
        s.ticks += 1;
        s.log.push(`tick:${s.ticks}`);
        return tick(s.ticks);
      },
      async stop() {
        s.stops += 1;
        s.log.push('stop');
        return stop();
      },
      onExit(listener: (handle: string) => void) {
        s.exits.add(listener);
        return () => s.exits.delete(listener);
      },
    } as unknown as Engine,
  };
  return s;
}

const again = (n: number): TickResult => ({ tick: n, actions: [], done: [], again: true });
const idle = (n: number): TickResult => ({ tick: n, actions: [], done: [], again: false });
const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test('without an event the second tick runs only after tick_s', async () => {
  const s = stubEngine();
  const ac = new AbortController();
  const done = runLoop(s.engine, { signal: ac.signal });
  await settle();
  expect(s.ticks).toBe(1);
  await vi.advanceTimersByTimeAsync(TICK_MS - 1);
  expect(s.ticks).toBe(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(s.ticks).toBe(2);
  ac.abort();
  await done;
});

test('a session exit wakes the loop at once', async () => {
  const s = stubEngine();
  const ac = new AbortController();
  const done = runLoop(s.engine, { signal: ac.signal });
  await settle();
  s.exit();
  await settle();
  expect(s.ticks).toBe(2);
  ac.abort();
  await done;
});

test('the explicit wake-up handle wakes the loop and is released at the end', async () => {
  const s = stubEngine();
  const ac = new AbortController();
  let wake: (() => void) | undefined;
  let released = 0;
  const done = runLoop(s.engine, {
    signal: ac.signal,
    wakeup(w) {
      wake = w;
      return () => {
        released += 1;
      };
    },
  });
  await settle();
  expect(s.ticks).toBe(1);
  wake?.();
  await settle();
  expect(s.ticks).toBe(2);
  ac.abort();
  await done;
  expect(released).toBe(1);
});

test('a wake-up during a tick starts the next tick without waiting', async () => {
  let release: (() => void) | undefined;
  const s = stubEngine((n) =>
    n === 1
      ? new Promise<TickResult>((resolve) => {
          release = () => resolve(idle(n));
        })
      : idle(n),
  );
  const ac = new AbortController();
  const done = runLoop(s.engine, { signal: ac.signal });
  await settle();
  s.exit();
  release?.();
  await settle();
  expect(s.ticks).toBe(2);
  await vi.advanceTimersByTimeAsync(TICK_MS - 1);
  expect(s.ticks).toBe(2);
  ac.abort();
  await done;
});

test('again runs the next tick at once, but only a bounded number of times in a row', async () => {
  const s = stubEngine(again);
  const ac = new AbortController();
  const done = runLoop(s.engine, { signal: ac.signal });
  await settle();
  expect(s.ticks).toBe(1 + MAX_IMMEDIATE_TICKS);
  await vi.advanceTimersByTimeAsync(TICK_MS - 1);
  expect(s.ticks).toBe(1 + MAX_IMMEDIATE_TICKS);
  await vi.advanceTimersByTimeAsync(1);
  // Nach dem Warten beginnt die Folge von vorn.
  expect(s.ticks).toBe(2 * (1 + MAX_IMMEDIATE_TICKS));
  ac.abort();
  await done;
});

test('a tick without again resets the immediate counter', async () => {
  const s = stubEngine((n) => (n === 3 ? idle(n) : again(n)));
  const ac = new AbortController();
  const done = runLoop(s.engine, { signal: ac.signal });
  await settle();
  expect(s.ticks).toBe(3);
  s.exit();
  await settle();
  expect(s.ticks).toBe(1 + MAX_IMMEDIATE_TICKS + 3);
  ac.abort();
  await done;
});

test('abort while waiting ends without another tick and stops the engine', async () => {
  const s = stubEngine();
  const ac = new AbortController();
  const done = runLoop(s.engine, { signal: ac.signal });
  await settle();
  ac.abort();
  await done;
  expect(s.ticks).toBe(1);
  expect(s.stops).toBe(1);
  expect(s.exits.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

test('abort during a tick lets it finish, then stops the engine', async () => {
  let release: (() => void) | undefined;
  const s = stubEngine(
    () =>
      new Promise<TickResult>((resolve) => {
        release = () => resolve(again(1));
      }),
  );
  const ac = new AbortController();
  const done = runLoop(s.engine, { signal: ac.signal });
  await settle();
  ac.abort();
  await settle();
  expect(s.stops).toBe(0);
  release?.();
  await done;
  expect(s.log).toEqual(['tick:1', 'stop']);
});

test('an already aborted signal runs no tick but still stops the engine', async () => {
  const s = stubEngine();
  const ac = new AbortController();
  ac.abort();
  await runLoop(s.engine, { signal: ac.signal });
  expect(s.log).toEqual(['stop']);
});

test('until ends the loop after the matching tick', async () => {
  const s = stubEngine(again);
  const ac = new AbortController();
  await runLoop(s.engine, { signal: ac.signal, until: (r) => r.tick === 3 });
  expect(s.log).toEqual(['tick:1', 'tick:2', 'tick:3', 'stop']);
  expect(s.exits.size).toBe(0);
});

test('an error of the tick propagates after the cleanup', async () => {
  const boom = new Error('boom');
  const s = stubEngine(() => {
    throw boom;
  });
  let released = 0;
  const ac = new AbortController();
  await expect(
    runLoop(s.engine, {
      signal: ac.signal,
      wakeup: () => () => {
        released += 1;
      },
    }),
  ).rejects.toBe(boom);
  expect(s.stops).toBe(1);
  expect(s.exits.size).toBe(0);
  expect(released).toBe(1);
});

test('the error of the tick wins over an error while stopping', async () => {
  const boom = new Error('boom');
  const s = stubEngine(
    () => {
      throw boom;
    },
    async () => {
      throw new Error('stop failed');
    },
  );
  await expect(runLoop(s.engine, { signal: new AbortController().signal })).rejects.toBe(boom);
});

test('an error while stopping propagates when the loop ended cleanly', async () => {
  const s = stubEngine(idle, async () => {
    throw new Error('stop failed');
  });
  await expect(
    runLoop(s.engine, { signal: new AbortController().signal, until: () => true }),
  ).rejects.toThrow('stop failed');
});

describe('commits in the working copy', () => {
  /** Fixture mit echter Arbeitskopie; `tick` darf als `backstube` schreiben. */
  async function setup(tick?: (n: number) => Promise<TickResult>) {
    const f = await loopFixture();
    const worker = await f.as('bs-w1');
    const s = stubEngine(tick);
    (s.engine as { deps: unknown }).deps = f.deps();
    const fw = fakeWatcher();
    let asleep: () => void = () => {};
    /** Erfüllt sich, wenn die Schleife das nächste Mal einschläft. */
    const nextSleep = () =>
      new Promise<void>((resolve) => {
        asleep = resolve;
      });
    const write = async (title: string, as = worker) => {
      await writeOp(as, { op: 'issue.create', title });
      fw.flush();
    };
    return { f, s, fw, write, nextSleep, sleeping: () => asleep() };
  }

  test('two commits of a session within the debounce window give one tick', async () => {
    const { s, fw, write, nextSleep, sleeping } = await setup();
    const ac = new AbortController();
    let slept = nextSleep();
    const done = runLoop(s.engine, { signal: ac.signal, watch: fw.watch, sleeping });
    await slept;
    expect(s.ticks).toBe(1);

    await write('eins');
    await vi.advanceTimersByTimeAsync(SESSION_DEBOUNCE_MS - 1);
    await write('zwei');
    await vi.advanceTimersByTimeAsync(SESSION_DEBOUNCE_MS - 1);
    expect(s.ticks).toBe(1);
    slept = nextSleep();
    await vi.advanceTimersByTimeAsync(1);
    await slept;
    expect(s.ticks).toBe(2);

    ac.abort();
    await done;
    expect(fw.watches.length).toBeGreaterThan(0);
    expect(fw.watches.every((w) => w.closed)).toBe(true);
  });

  test('a commit of backstube itself does not wake the loop', async () => {
    const ctx: { f?: Awaited<ReturnType<typeof loopFixture>>; flush?: () => number } = {};
    const { f, s, fw, write, nextSleep, sleeping } = await setup(async (n) => {
      if (n === 1) {
        await writeOp(await (ctx.f as typeof f).as('backstube'), {
          op: 'issue.create',
          title: 'eigen',
        });
        ctx.flush?.();
      }
      return idle(n);
    });
    ctx.f = f;
    ctx.flush = () => fw.flush();
    const ac = new AbortController();
    let slept = nextSleep();
    const done = runLoop(s.engine, { signal: ac.signal, watch: fw.watch, sleeping });
    await slept;
    await vi.advanceTimersByTimeAsync(SESSION_DEBOUNCE_MS * 4);
    expect(s.ticks).toBe(1);

    slept = nextSleep();
    await write('fremd');
    await vi.advanceTimersByTimeAsync(SESSION_DEBOUNCE_MS);
    await slept;
    expect(s.ticks).toBe(2);

    ac.abort();
    await done;
  });

  test('a commit of the human wakes the loop', async () => {
    const { f, s, fw, write, nextSleep, sleeping } = await setup();
    const human = await f.as(f.b.handle);
    const ac = new AbortController();
    let slept = nextSleep();
    const done = runLoop(s.engine, { signal: ac.signal, watch: fw.watch, sleeping });
    await slept;
    expect(s.ticks).toBe(1);

    slept = nextSleep();
    await write('Antwort', human);
    await vi.advanceTimersByTimeAsync(SESSION_DEBOUNCE_MS);
    await slept;
    expect(s.ticks).toBe(2);

    ac.abort();
    await done;
  });

  test('the watches are closed when the tick fails', async () => {
    const boom = new Error('boom');
    const { s, fw } = await setup(async () => {
      throw boom;
    });
    await expect(
      runLoop(s.engine, { signal: new AbortController().signal, watch: fw.watch }),
    ).rejects.toBe(boom);
    expect(fw.watches.length).toBeGreaterThan(0);
    expect(fw.watches.every((w) => w.closed)).toBe(true);
  });
});
