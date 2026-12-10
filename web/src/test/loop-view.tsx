/**
 * Prüfstand für den Tab Loop: die echte `LoopView` mit Router, Issue-Store, einem echten `Writes`
 * (dessen `call` ein Mock ist) und einem `LoopStore`, den der Test über `apply` füttert. Die Uhr ist
 * fest; keine Anzeige hängt an der Wanduhr.
 */
import type { JournalEvent, LoopState } from '@backe/loop/read-model-types.ts';
import type { IssueJson } from '@backe/ui/api.ts';
import { act, cleanup, render } from '@testing-library/react';
import { vi } from 'vitest';
import { Router, RouterContext } from '../app/router.ts';
import { LoopStore } from '../data/loop-store.ts';
import { Store } from '../data/store.ts';
import { StoreContext } from '../data/store-context.tsx';
import { WriteContext } from '../data/write-context.tsx';
import { Writes } from '../data/writes.ts';
import type { Clock } from '../lib/use-now.ts';
import LoopView from '../views/LoopView.tsx';
import { preload } from './chunks.ts';
import { testState } from './state.ts';
import { flushFrames, installXyflowStubs } from './xyflow.ts';

export const call = vi.fn<(name: string, args: unknown) => Promise<unknown>>();

/** Der feste Zeitpunkt der Tests. */
export const NOW = Date.parse('2026-11-28T10:00:12Z');
export const clock: Clock = { now: () => NOW };

/**
 * `graph: false` lädt den Graph-Chunk nicht vor; für einen Test, der ihn per Mock scheitern lässt.
 */
export function registerLoopViewHarness(opts: { graph?: boolean } = {}): void {
  if (opts.graph !== false) preload(() => import('../components/loop/LoopGraph.tsx'));
  let uninstall = () => {};
  beforeEach(() => {
    uninstall = installXyflowStubs();
    call.mockReset();
    call.mockResolvedValue({ paused: { all: true, repos: [] } });
  });
  afterEach(() => {
    // Erst abbauen, dann die Stubs zurück: xyflow räumt beim Unmount noch mit ihnen auf.
    cleanup();
    uninstall();
    localStorage.clear();
  });
}

/**
 * Lässt den Graph-Chunk auflösen und xyflow vermessen; Folge-Updates im nächsten Frame führt
 * `flushFrames` aus, statt auf einen echten Frame zu warten.
 */
export async function settle(): Promise<void> {
  await act(async () => {});
  await act(async () => flushFrames());
}

export function loopState(over: Partial<LoopState> = {}): LoopState {
  return {
    instance: { running: true, host: 'h', pid: 1, last_tick: '2026-11-28T10:00:00Z' },
    paused: { all: false, repos: [] },
    shifts: [],
    orders: [],
    triaged: [],
    workflows: { default: ['spec', 'build'] },
    integrate_targets: {},
    integrate_returns: {},
    issue_workflows: {},
    limits: { review_rounds: 3, integrate_rounds: 2 },
    scope: [],
    slots: [],
    runs: [],
    merges: [],
    rounds: [],
    queues: [],
    attention: [],
    ...over,
  };
}

export function entry(id: number, over: Partial<JournalEvent> = {}): JournalEvent {
  return {
    id,
    tick: 1,
    issue: null,
    run: null,
    action: 'spawn',
    rule: 'Dispatch 3.2',
    status: 'succeeded',
    payload: null,
    created_at: `2026-11-28T10:00:${String(id).padStart(2, '0')}Z`,
    ...over,
  };
}

export function view(
  opts: {
    state?: LoopState | undefined;
    journal?: JournalEvent[];
    issues?: IssueJson[];
    canWrite?: boolean;
    fetch?: (url: string) => Promise<Response>;
    backlog?: string;
    /** Die per Route gewählte Schicht. */
    shift?: string;
  } = {},
) {
  const backlog = opts.backlog ?? 'acme';
  const path = `/b/${backlog}/loop`;
  window.history.replaceState(null, '', opts.shift === undefined ? path : `${path}/${opts.shift}`);
  const router = new Router(window);
  const store = new Store();
  store.load(testState(opts.issues ?? []));
  const writes = new Writes(store, {
    call: call as never,
    upload: (async () => ({ commit: null })) as never,
    refresh: async () => {},
  });
  // Ohne eigenen Fetch antwortet das Journal mit einer leeren letzten Seite: Das Panel lädt beim
  // Öffnen seine erste Seite, und die Tests sehen nur die Einträge, die sie selbst anhängen.
  const fetch = opts.fetch ?? (async () => new Response(JSON.stringify({ events: [] })));
  const loop = new LoopStore(backlog, fetch as never);
  if (opts.state !== undefined) loop.apply(opts.state);
  if (opts.journal !== undefined) loop.appendJournal(opts.journal);
  const access = { backlog, canWrite: opts.canWrite ?? true, me: 'spw', writes };
  const tree = (shift: string | undefined) => (
    <RouterContext.Provider value={router}>
      <StoreContext.Provider value={store}>
        <WriteContext.Provider value={access}>
          <LoopView backlog={backlog} loop={loop} shift={shift} clock={clock} />
        </WriteContext.Provider>
      </StoreContext.Provider>
    </RouterContext.Provider>
  );
  const result = render(tree(opts.shift));
  return {
    loop,
    store,
    router,
    apply: (s: LoopState) => act(() => loop.apply(s)),
    /** Eine andere Schicht per Route, wie sie die App bei einem Routenwechsel hereinreicht. */
    showShift: (shift: string | undefined) => result.rerender(tree(shift)),
    ...result,
  };
}
