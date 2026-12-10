import type { LoopJson } from '@backe/ui/api.ts';
import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { m as app } from '../app/app.messages.ts';
import { shortShift } from '../app/loop-format.ts';
import { type LoopScopeOpts, loopGraph, loopRows } from '../app/loop-model.ts';
import { useLinkClick, useRouter } from '../app/router.ts';
import { routeHref } from '../app/routes.ts';
import { ChunkBoundary } from '../components/ChunkBoundary.tsx';
import { ErrorAlert } from '../components/ErrorPage.tsx';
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
import { type ApiError, asApiError } from '../data/api-client.ts';
import type { LoopStore } from '../data/loop-store.ts';
import { useStore } from '../data/store-context.tsx';
import { useSignal } from '../data/use-signal.ts';
import { useWrites } from '../data/write-context.tsx';
import { formatDate } from '../lib/format.ts';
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
  /** Die per Route gewählte Schicht (`/b/<b>/loop/<uuid>`); ohne die aktuelle. */
  shift?: string;
  /** Die Uhr der Zeitangaben; Tests geben eine feste mit. */
  clock?: Clock;
};

/**
 * Auswahl der Schicht (ui.md §2.18), neueste zuerst: Startzeit, bei der offenen »läuft seit«, die
 * Aufträge und die gekürzte UUID. Die Wahl navigiert auf die Route der Schicht, die neueste auf die
 * Standardansicht. Eine unbekannte ID steht als gesperrter Platzhalter da, damit keine echte
 * Schicht gewählt scheint.
 */
function ShiftSelect(props: { backlog: string; loop: LoopStore; selected: string | undefined }) {
  const { backlog, loop, selected } = props;
  const shifts = useSignal(loop.shifts);
  const orders = useSignal(loop.orders);
  const router = useRouter();
  if (shifts.length === 0) return null;
  const ordersOf = (ids: number[]) =>
    orders
      .filter((o) => ids.includes(o.id))
      .map((o) => m.orderLabel(o.kind, o.ref))
      .join(', ');
  return (
    <select
      aria-label={m.shift}
      value={selected ?? ''}
      onChange={(e) => {
        const id = e.target.value;
        router.navigate(
          routeHref(
            id === shifts[0]?.id ? { kind: 'loop', backlog } : { kind: 'loop', backlog, shift: id },
          ),
        );
      }}
      className="h-7 rounded-md border bg-background px-2 text-xs outline-none focus-visible:ring-[3px] focus-visible:ring-ring"
    >
      {selected !== undefined && !shifts.some((s) => s.id === selected) && (
        <option value={selected} disabled>
          {shortShift(selected)}
        </option>
      )}
      {shifts.map((s) => {
        const start = formatDate(s.started_at);
        return (
          <option key={s.id} value={s.id}>
            {m.shiftLabel(
              s.ended_at === undefined ? m.shiftRunningSince(start) : start,
              ordersOf(s.orders),
              shortShift(s.id),
            )}
          </option>
        );
      })}
    </select>
  );
}

/** Der Link »zur aktuellen Schicht«: die Route ohne UUID. */
function CurrentShiftLink({ backlog }: { backlog: string }) {
  const go = useLinkClick();
  const href = routeHref({ kind: 'loop', backlog });
  return (
    <a href={href} onClick={go(href)} className="underline underline-offset-2">
      {m.shiftCurrent}
    </a>
  );
}

function Toolbar(props: {
  backlog: string;
  loop: LoopStore;
  selected: string | undefined;
  view: View;
  onView: (view: View) => void;
  order: number | undefined;
  onOrder: (order: number | undefined) => void;
  activeOnly: boolean;
  onActiveOnly: (on: boolean) => void;
}) {
  const { backlog, loop, selected, view, onView, order, onOrder, activeOnly, onActiveOnly } = props;
  const orders = useSignal(loop.orders);
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
      <ShiftSelect backlog={backlog} loop={loop} selected={selected} />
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

/** Antwort auf `GET …/loop?shift=<id>`; ohne `json` und `error` ist die Schicht unbekannt (404). */
type ShiftAnswer = { id: string; json?: LoopJson; error?: ApiError };

/**
 * Der Stand, den der Tab zeigt, und die Antwort auf eine geholte Schicht. Ist die per Route gewählte
 * Schicht die des Live-Zustands, bleibt er live; sonst holt der Hook ihn einmal je ID, und aus der
 * Antwort stammen nur Schicht (samt der Liste, die ihre Aufträge nennt, auch wenn sie zu alt für die
 * des Live-Zustands ist), Läufe, Merge-Jobs, Runden und Workflows, alles andere bleibt live. Eine
 * beendete Schicht ändert sich nicht mehr; die Antwort bleibt darum der Stand beim Öffnen.
 */
function useShownLoop(loop: LoopStore, shift: string | undefined) {
  const live = useSignal(loop.toJson);
  // Nur eine andere als die Schicht des Live-Zustands wird geholt, und erst, wenn er da ist: Davor
  // ist nicht zu sagen, ob die Route nicht gerade auf seine Schicht zeigt.
  const remote =
    shift !== undefined && live !== undefined && shift !== live.shift?.id ? shift : undefined;
  const [fetched, setFetched] = useState<ShiftAnswer | undefined>(undefined);
  useEffect(() => {
    if (remote === undefined) return;
    let current = true;
    loop.fetchShift(remote).then(
      (json) => current && setFetched(json === undefined ? { id: remote } : { id: remote, json }),
      (cause) => current && setFetched({ id: remote, error: asApiError(cause) }),
    );
    return () => {
      current = false;
    };
  }, [loop, remote]);
  // Eine Antwort für eine andere ID gilt nicht: Die neue lädt noch.
  const answer = remote !== undefined && fetched?.id === remote ? fetched : undefined;
  const state = useMemo((): LoopJson | undefined => {
    if (remote === undefined) return live;
    if (live === undefined || answer?.json === undefined) return undefined;
    const { shift: chosen, shifts, runs, rounds, issue_workflows, merges } = answer.json;
    return { ...live, shift: chosen, shifts, runs, rounds, issue_workflows, merges };
  }, [remote, live, answer]);
  return { state, live, answer };
}

/**
 * Hauptfläche: Graph oder Liste der Issues im Bereich (ui.md §2.18). Beide rechnen auf dem
 * Store-Snapshot und dem Stand des Loops und aktualisieren sich live. Eine per Route gewählte
 * Schicht zeigt nur ihre Mitglieder.
 */
function LoopMain(props: {
  backlog: string;
  loop: LoopStore;
  shift: string | undefined;
  state: LoopJson | undefined;
  answer: ShiftAnswer | undefined;
  clock: Clock;
  selected: string | undefined;
  onSelect: (id: string) => void;
}) {
  const { backlog, loop, shift, state, answer, clock, selected, onSelect } = props;
  const store = useStore();
  const snapshot = useSignal(store.toSnapshot);
  const [stored, setStored] = useState(() => ({ backlog, view: readView(backlog) }));
  const view = stored.backlog === backlog ? stored.view : readView(backlog);
  const [chosen, setChosen] = useState<number | undefined>(undefined);
  const [activeOnly, setActiveOnly] = useState(false);
  // Ein Auftrag, den es nicht mehr gibt, filtert nicht mehr.
  const order = state?.orders.some((o) => o.id === chosen) === true ? chosen : undefined;

  const { me } = useWrites();
  const pinned = shift !== undefined;
  const opts = useMemo(
    (): LoopScopeOpts =>
      order === undefined ? { activeOnly, me, pinned } : { order, activeOnly, me, pinned },
    [order, activeOnly, me, pinned],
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
  const shown = state?.shift;
  const shifts = useSignal(loop.shifts);

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <Toolbar
        backlog={backlog}
        loop={loop}
        selected={shift ?? shown?.id}
        view={view}
        onView={changeView}
        order={order}
        onOrder={setChosen}
        activeOnly={activeOnly}
        onActiveOnly={setActiveOnly}
      />
      {shown?.ended_at !== undefined && (
        <p className="flex flex-wrap gap-x-2 text-sm text-muted-foreground">
          <span>{m.shiftEnded(formatDate(shown.started_at), formatDate(shown.ended_at))}</span>
          {shifts[0]?.id !== shown.id && <CurrentShiftLink backlog={backlog} />}
        </p>
      )}
      {answer?.error !== undefined ? (
        <ErrorAlert
          title={m.shiftLoadFailed}
          message={answer.error.message}
          hint={answer.error.hint}
        />
      ) : answer !== undefined && answer.json === undefined ? (
        <p className="flex flex-wrap gap-x-2 text-sm text-muted-foreground">
          <span>{m.shiftUnknown}</span>
          <CurrentShiftLink backlog={backlog} />
        </p>
      ) : state === undefined ? (
        <p role="status" className="text-sm text-muted-foreground">
          {app.loading}
        </p>
      ) : empty ? (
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
            <LoopGraph
              graph={graph}
              selected={selected}
              onSelect={onSelect}
              clock={clock}
              // Startansicht nur bei neuer Schicht oder neuem Filter (ui.md §2.18).
              viewKey={`${shown?.id ?? ''}|${order ?? ''}|${activeOnly}`}
            />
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
export default function LoopView({ backlog, loop, shift, clock = systemClock }: Props) {
  const now = useNow(clock);
  // Die Schnellansicht liest denselben Stand wie Graph und Liste, auch bei einer vergangenen Schicht.
  const { state, live, answer } = useShownLoop(loop, shift);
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
              shift={shift}
              state={state}
              answer={answer}
              clock={clock}
              selected={quick}
              onSelect={select}
            />
            <JournalPanel backlog={backlog} loop={loop} issue={issue} onIssue={setIssue} />
          </div>
        </div>
        <StatusLine loop={loop} now={now} />
        <QuickView
          backlog={backlog}
          state={state}
          live={live}
          now={now}
          id={quick}
          onClose={() => setQuick(undefined)}
        />
      </div>
    </QuickViewContext>
  );
}
