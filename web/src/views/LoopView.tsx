import { lazy, Suspense, useCallback, useMemo, useState } from 'react';
import { m as app } from '../app/app.messages.ts';
import { type LoopScopeOpts, loopGraph, loopRows } from '../app/loop-model.ts';
import { ChunkBoundary } from '../components/ChunkBoundary.tsx';
import { AttentionPanel } from '../components/loop/AttentionPanel.tsx';
import { QuickViewContext } from '../components/loop/IssueLink.tsx';
import { JournalPanel } from '../components/loop/JournalPanel.tsx';
import { LoopList } from '../components/loop/LoopList.tsx';
import { QueuesPanel } from '../components/loop/QueuesPanel.tsx';
import { QuickView } from '../components/loop/QuickView.tsx';
import { SlotsPanel } from '../components/loop/SlotsPanel.tsx';
import { StatusLine } from '../components/loop/StatusLine.tsx';
import { TriagePanel } from '../components/loop/TriagePanel.tsx';
import { Button } from '../components/ui/button.tsx';
import type { LoopStore } from '../data/loop-store.ts';
import { useStore } from '../data/store-context.tsx';
import { useSignal } from '../data/use-signal.ts';
import { useWrites } from '../data/write-context.tsx';
import { readText, writeText } from '../lib/storage.ts';
import { type Clock, systemClock, useNow } from '../lib/use-now.ts';
import { m } from './loop.messages.ts';

// Der Graph lädt als eigener Chunk, derselbe Graph wie im Abschnitt Abhängigkeiten (ui.md §2.9.5,
// §2.16): Erst wer den Graphen sieht, lädt `@xyflow/react` und dagre.
const LoopGraph = lazy(async () => ({
  default: (await import('../components/loop/LoopGraph.tsx')).LoopGraph,
}));

type View = 'graph' | 'list';

/** Graph oder Liste je Backlog im `localStorage` (ui.md §2.18); ein fremder Wert gilt als Graph. */
const viewKey = (backlog: string) => `backe-ui:${backlog}:loop-view`;
const readView = (backlog: string): View =>
  readText(viewKey(backlog)) === 'list' ? 'list' : 'graph';

type Props = {
  backlog: string;
  loop: LoopStore;
  /** Die Uhr der Zeitangaben; Tests geben eine feste mit. */
  clock?: Clock;
};

function Toolbar(props: {
  loop: LoopStore;
  view: View;
  onView: (view: View) => void;
  order: number | undefined;
  onOrder: (order: number | undefined) => void;
  activeOnly: boolean;
  onActiveOnly: (on: boolean) => void;
}) {
  const { loop, view, onView, order, onOrder, activeOnly, onActiveOnly } = props;
  const orders = useSignal(loop.orders);
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
      <fieldset aria-label={m.view} className="flex gap-1 border-0 p-0">
        {(['graph', 'list'] as const).map((v) => (
          <Button
            key={v}
            type="button"
            size="xs"
            variant={view === v ? 'secondary' : 'ghost'}
            aria-pressed={view === v}
            onClick={() => onView(v)}
          >
            {v === 'graph' ? m.viewGraph : m.viewList}
          </Button>
        ))}
      </fieldset>
      <select
        aria-label={m.order}
        value={order ?? ''}
        onChange={(e) => onOrder(e.target.value === '' ? undefined : Number(e.target.value))}
        className="h-7 rounded-md border bg-background px-2 text-xs outline-none focus-visible:ring-[3px] focus-visible:ring-ring"
      >
        <option value="">{m.allOrders}</option>
        {orders.map((o) => (
          <option key={o.id} value={o.id}>
            {m.orderLabel(o.kind, o.ref)}
          </option>
        ))}
      </select>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          className="size-4 accent-primary"
          checked={activeOnly}
          onChange={(e) => onActiveOnly(e.target.checked)}
        />
        {m.activeOnly}
      </label>
    </div>
  );
}

/**
 * Hauptfläche: Graph oder Liste der Issues im Bereich (ui.md §2.18). Beide rechnen auf dem
 * Store-Snapshot und dem Stand des Loops und aktualisieren sich live.
 */
function LoopMain(props: {
  backlog: string;
  loop: LoopStore;
  clock: Clock;
  selected: string | undefined;
  onSelect: (id: string) => void;
}) {
  const { backlog, loop, clock, selected, onSelect } = props;
  const store = useStore();
  const snapshot = useSignal(store.toSnapshot);
  const state = useSignal(loop.toJson);
  const [stored, setStored] = useState(() => ({ backlog, view: readView(backlog) }));
  const view = stored.backlog === backlog ? stored.view : readView(backlog);
  const [chosen, setChosen] = useState<number | undefined>(undefined);
  const [activeOnly, setActiveOnly] = useState(false);
  // Ein Auftrag, den es nicht mehr gibt, filtert nicht mehr.
  const order = state?.orders.some((o) => o.id === chosen) === true ? chosen : undefined;

  const { me } = useWrites();
  const opts = useMemo(
    (): LoopScopeOpts => (order === undefined ? { activeOnly, me } : { order, activeOnly, me }),
    [order, activeOnly, me],
  );
  const graph = useMemo(
    () =>
      view === 'graph' && snapshot !== undefined && state !== undefined
        ? loopGraph(snapshot, state, opts)
        : undefined,
    [view, snapshot, state, opts],
  );
  const list = useMemo(
    () =>
      view === 'list' && snapshot !== undefined && state !== undefined
        ? loopRows(snapshot, state, opts)
        : undefined,
    [view, snapshot, state, opts],
  );

  const changeView = (next: View) => {
    setStored({ backlog, view: next });
    writeText(viewKey(backlog), next);
  };
  const empty = graph?.nodes.length === 0 || list?.rows.length === 0;

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <Toolbar
        loop={loop}
        view={view}
        onView={changeView}
        order={order}
        onOrder={setChosen}
        activeOnly={activeOnly}
        onActiveOnly={setActiveOnly}
      />
      {empty ? (
        <p className="text-sm text-muted-foreground">{m.emptyScope}</p>
      ) : graph !== undefined ? (
        <ChunkBoundary>
          <Suspense
            fallback={
              <p role="status" className="text-sm text-muted-foreground">
                {app.loading}
              </p>
            }
          >
            <LoopGraph graph={graph} selected={selected} onSelect={onSelect} clock={clock} />
          </Suspense>
        </ChunkBoundary>
      ) : (
        list !== undefined && (
          <LoopList rows={list.rows} more={list.more} selected={selected} onSelect={onSelect} />
        )
      )}
    </div>
  );
}

/**
 * Tab Loop (ui.md §2.18), als eigener Chunk geladen: Statuszeile, Seitenleiste (Slots,
 * Merge-Queues, Braucht dich, Von der Triage entschieden), Graph oder Liste und das Journal. Ein
 * Knoten, eine Zeile oder ein Link auf ein Issue öffnet die Schnellansicht; Knoten und Zeile
 * filtern dazu das Journal.
 */
export default function LoopView({ backlog, loop, clock = systemClock }: Props) {
  const now = useNow(clock);
  const [issue, setIssue] = useState<string | undefined>(undefined);
  const [quick, setQuick] = useState<string | undefined>(undefined);
  // Stabil: Der Graph baut sonst bei jedem Render alle Knotenobjekte neu.
  const select = useCallback((id: string) => {
    setIssue(id);
    setQuick(id);
  }, []);
  return (
    <QuickViewContext value={setQuick}>
      <div className="flex h-full min-h-0 flex-col">
        <h1 className="sr-only">{m.title}</h1>
        <div className="grid min-h-0 flex-1 content-start gap-4 overflow-auto p-4 lg:grid-cols-[20rem_minmax(0,1fr)]">
          <aside className="space-y-4">
            <SlotsPanel backlog={backlog} loop={loop} now={now} />
            <QueuesPanel backlog={backlog} loop={loop} now={now} />
            <AttentionPanel backlog={backlog} loop={loop} />
            <TriagePanel backlog={backlog} now={now} />
          </aside>
          <div className="flex min-w-0 flex-col gap-4">
            <LoopMain
              backlog={backlog}
              loop={loop}
              clock={clock}
              selected={quick}
              onSelect={select}
            />
            <JournalPanel backlog={backlog} loop={loop} issue={issue} onIssue={setIssue} />
          </div>
        </div>
        <StatusLine loop={loop} now={now} />
        <QuickView backlog={backlog} loop={loop} id={quick} onClose={() => setQuick(undefined)} />
      </div>
    </QuickViewContext>
  );
}
