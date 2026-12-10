/**
 * Abhängigkeitsgraph eines Issues (ui.md §2.9.5) mit xyflow. Das Modul lädt erst, wenn der
 * Abschnitt sichtbar wird; darum steht auch das Stylesheet von xyflow nur hier. `FlowGraph` ist
 * dieselbe Fläche ohne die Knoten des Abschnitts: Der Graph des Tabs Loop (ui.md §2.18) gibt seinen
 * eigenen Knoten-Renderer und seine Knotengröße hinein und teilt so Komponente und Chunk.
 */
import '@xyflow/react/dist/style.css';
import { type Locale, locale } from '@backe/i18n/locale.ts';
import {
  Controls,
  type Edge,
  type EdgeMarker,
  getViewportForBounds,
  MarkerType,
  type Node,
  type NodeHandle,
  type NodeProps,
  type NodeTypes,
  Position,
  ReactFlow,
  useOptionsStore,
  useReactFlow,
  useViewportStore,
  type Viewport,
} from '@xyflow/react';
import {
  type ComponentType,
  type CSSProperties,
  type MutableRefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { DepEdge, DepEdgeKind, DepNode, DepGraph as Graph } from '../../app/dep-graph.ts';
import { useResolvedTheme } from '../../lib/use-resolved-theme.ts';
import { cn } from '../../lib/utils.ts';
import { m } from '../../views/deps.messages.ts';
import { DepIssueNode, DepMoreNode, type IssueNodeData, type MoreFlowNode } from './DepNode.tsx';
import {
  DEP_MORE_ID,
  DEP_NODE_SIZE,
  layoutDeps,
  type NodeSize,
  type SizeOf,
  sizeFn,
} from './dep-layout.ts';

const STROKE = 'var(--muted-foreground)';
/** Linienmuster je Kantenart; `depends_on` durchgezogen. */
const DASH: Record<DepEdgeKind, string | undefined> = {
  depends_on: undefined,
  blocked_by: '6 4',
  parent: '2 4',
  start: '12 4',
  merge: '10 3 2 3',
};
/** Strichstärke je Kantenart: `start` dünn (ui.md §2.18), nicht nur anders gefärbt (§2.13). */
const WIDTH: Record<DepEdgeKind, number> = {
  depends_on: 1.5,
  blocked_by: 1.5,
  parent: 1.5,
  start: 0.75,
  merge: 1.5,
};
const MARKER: EdgeMarker = { type: MarkerType.ArrowClosed, color: STROKE };

const MIN_ZOOM = 0.25;
/** Unter diesem Zoom sind die Knotentexte (12–14 px) kaum noch lesbar. */
export const READABLE_ZOOM = 0.75;
/** Rand beim Einpassen; eine Zahl nähme xyflow seit Version 13 als Pixel. */
const FIT = { maxZoom: 1, padding: '10%' } as const;

/**
 * Feste Maße und Andockpunkte (Mitte oben, Mitte unten) gleich am Knoten: Ohne sie verwirft
 * xyflow bei jedem neuen Knotenobjekt die Messung, und die Kanten fehlen, bis neu gemessen ist.
 * Die `Handle`s im DOM sind auf dieselben Punkte gebracht (siehe `HANDLE_STYLE` in
 * `DepNode.tsx`), sonst springen die Kanten zwischen Vorgabe und Messung. Je Größe einmal gebaut.
 */
type Fixed = {
  size: { width: number; height: number; measured: { width: number; height: number } };
  handles: NodeHandle[];
};
const fixedCache = new WeakMap<NodeSize, Fixed>();
function fixedOf(size: NodeSize): Fixed {
  let fixed = fixedCache.get(size);
  if (fixed === undefined) {
    const { width, height } = size;
    const handle = { id: null, x: width / 2, width: 0, height: 0 } as const;
    fixed = {
      size: { width, height, measured: { width, height } },
      handles: [
        { ...handle, type: 'target', position: Position.Top, y: 0 },
        { ...handle, type: 'source', position: Position.Bottom, y: height },
      ],
    };
    fixedCache.set(size, fixed);
  }
  return fixed;
}

/** Farben von xyflow auf die Tokens aus `styles.css`, damit beide Themes AA-Kontrast halten. */
const THEME = {
  '--xy-background-color': 'var(--background)',
  '--xy-controls-button-background-color': 'var(--card)',
  '--xy-controls-button-background-color-hover': 'var(--accent)',
  '--xy-controls-button-color': 'var(--foreground)',
  '--xy-controls-button-color-hover': 'var(--foreground)',
  '--xy-controls-button-border-color': 'var(--border)',
  '--xy-attribution-background-color': 'var(--background)',
} as CSSProperties;

/**
 * xyflow kennzeichnet Knoten und Kanten mit englischem `aria-roledescription`; die Rolle sagt
 * hier nichts, was Link und Beschriftung nicht schon sagen.
 */
const NO_ROLE_DESCRIPTION = { 'aria-roledescription': undefined };

/**
 * Beschriftungen der Steuerung je Locale, einmal gebaut: Ein neues Objekt je Render ließe
 * xyflow die Option jedes Mal neu setzen. Nur die Steuerung braucht sie, Knoten und Kanten
 * sind nicht fokussierbar.
 */
const ariaLabelCache = new Map<Locale, Record<string, string>>();
function ariaLabels(): Record<string, string> {
  const l = locale();
  let labels = ariaLabelCache.get(l);
  if (labels === undefined) {
    labels = {
      'controls.ariaLabel': m.controls,
      'controls.zoomIn.ariaLabel': m.zoomIn,
      'controls.zoomOut.ariaLabel': m.zoomOut,
      'controls.fitView.ariaLabel': m.fitView,
    };
    ariaLabelCache.set(l, labels);
  }
  return labels;
}

type Positions = ReadonlyMap<string, { x: number; y: number }>;

/**
 * Startansicht: alles eingepasst, solange es lesbar bleibt; sonst `READABLE_ZOOM` mit der
 * Mitte in der Mitte der Fläche. Ein großer Graph zeigt so das Issue selbst statt eines
 * unlesbaren Ausschnitts irgendwo in einer langen Reihe.
 */
function startViewport(
  positions: Positions,
  centre: string,
  size: SizeOf,
  width: number,
  height: number,
) {
  const sizeOf = sizeFn(size);
  const all = [...positions];
  if (all.length === 0) return { x: 0, y: 0, zoom: 1 };
  const x = Math.min(...all.map(([, p]) => p.x));
  const y = Math.min(...all.map(([, p]) => p.y));
  const bounds = {
    x,
    y,
    width: Math.max(...all.map(([id, p]) => p.x + sizeOf(id).width)) - x,
    height: Math.max(...all.map(([id, p]) => p.y + sizeOf(id).height)) - y,
  };
  const fit = getViewportForBounds(bounds, width, height, MIN_ZOOM, FIT.maxZoom, FIT.padding);
  const c = positions.get(centre);
  if (fit.zoom >= READABLE_ZOOM || c === undefined) return fit;
  const zoom = READABLE_ZOOM;
  const cs = sizeOf(centre);
  return {
    x: width / 2 - (c.x + cs.width / 2) * zoom,
    y: height / 2 - (c.y + cs.height / 2) * zoom,
    zoom,
  } satisfies Viewport;
}

/**
 * Ansicht nach neuem Layout: Anker ist der Knoten aus `before`, der auch in `after` steht und
 * dessen Mitte der Bildmitte am nächsten liegt. Die Ansicht verschiebt sich um seinen Versatz
 * mal Zoom, so bleibt er an seiner Bildschirmposition; der Zoom bleibt. Ohne gemeinsamen Knoten
 * bleibt die Ansicht, wie sie ist.
 */
export function anchoredViewport(
  before: Positions,
  after: Positions,
  viewport: Viewport,
  size: SizeOf,
  width: number,
  height: number,
): Viewport {
  const { x, y, zoom } = viewport;
  const sizeOf = sizeFn(size);
  // Bildmitte in Flusskoordinaten, verglichen mit den Knotenmitten.
  const cx = (width / 2 - x) / zoom;
  const cy = (height / 2 - y) / zoom;
  let best = Number.POSITIVE_INFINITY;
  let shift = { x: 0, y: 0 };
  for (const [id, b] of before) {
    const a = after.get(id);
    if (a === undefined) continue;
    const s = sizeOf(id);
    const d = (b.x + s.width / 2 - cx) ** 2 + (b.y + s.height / 2 - cy) ** 2;
    if (d < best) {
      best = d;
      shift = { x: a.x - b.x, y: a.y - b.y };
    }
  }
  if (shift.x === 0 && shift.y === 0) return viewport;
  return { x: x - shift.x * zoom, y: y - shift.y * zoom, zoom };
}

/**
 * Setzt die Startansicht beim Einhängen und bei jedem neuen `viewKey`; Titel und States lassen
 * sie stehen. Eine neue Struktur bei gleichem `viewKey` lässt sie stehen oder hält sie mit
 * `anchor` am Anker (`anchoredViewport`) und meldet das über `onGlide(true)`; eine Startansicht
 * springt und meldet `onGlide(false)`, auch mitten in einem Gleiten. Erst mit `panZoom` und
 * gemessener Fläche: davor verwirft xyflow die Ansicht, und beim Einhängen soll nicht die
 * Reihenfolge der Effekte entscheiden. »Graph einpassen« in der Steuerung passt dagegen immer
 * alles ein; das ist ausdrücklich gewollt.
 */
function StartView(props: {
  viewKey: string;
  anchor: boolean;
  onGlide: (on: boolean) => void;
  positions: Positions;
  centre: string;
  size: SizeOf;
  /** Hält die zuletzt gesetzte Ansicht; `FlowGraph` liest daran, ob schon eine steht. */
  placed: MutableRefObject<{ viewKey: string; positions: Positions } | null>;
}) {
  const { viewKey, anchor, onGlide, positions, centre, size, placed } = props;
  const { getViewport, setViewport } = useReactFlow();
  const ready = useOptionsStore((s) => s.panZoom !== null);
  const width = useViewportStore((s) => s.width);
  const height = useViewportStore((s) => s.height);
  useEffect(() => {
    if (!ready || width === 0 || height === 0) return;
    const last = placed.current;
    if (last?.viewKey === viewKey && last.positions === positions) return;
    placed.current = { viewKey, positions };
    if (last?.viewKey !== viewKey) {
      onGlide(false);
      void setViewport(startViewport(positions, centre, size, width, height));
      return;
    }
    if (!anchor) return;
    const current = getViewport();
    const next = anchoredViewport(last.positions, positions, current, size, width, height);
    if (next === current) return;
    onGlide(true);
    void setViewport(next);
  }, [
    ready,
    width,
    height,
    viewKey,
    anchor,
    onGlide,
    positions,
    centre,
    size,
    placed,
    getViewport,
    setViewport,
  ]);
  return null;
}

/** Ein Issue-Knoten mit den Daten seines Renderers. */
export type FlowIssueNode<D extends Record<string, unknown>> = Node<D, 'issue'>;
type FlowNode<D extends Record<string, unknown>> = FlowIssueNode<D> | MoreFlowNode;

/**
 * Der Eintrag einer Art in `kinds`: nur ein eigener Schlüssel, nie ein geerbter (`constructor`),
 * und nie `issue` oder `more`, die die Fläche selbst rendert.
 */
function kindEntry<E>(kinds: Record<string, E> | undefined, kind: string | undefined) {
  if (kinds === undefined || kind === undefined || kind === 'issue' || kind === 'more') return;
  return Object.hasOwn(kinds, kind) ? kinds[kind] : undefined;
}

/**
 * Darf das Knotenobjekt der letzten Runde bleiben? Nur dann behält xyflow seinen internen Knoten
 * und rendert ihn nicht neu. Das Issue zählt nach Identität: Der Store hält sie für unveränderte
 * Issues, ein Patch ersetzt nur die Objekte der geänderten.
 */
function sameDepNode(d: IssueNodeData, next: IssueNodeData): boolean {
  const node = next.node;
  return (
    d.node.issue === node.issue &&
    d.node.role === node.role &&
    d.node.open === node.open &&
    d.node.hidden === node.hidden &&
    d.node.expanded === node.expanded &&
    // Der Knoten fragt nur, ob es einen Sammelknoten gibt; dessen Zahl allein rendert keinen neu.
    d.more > 0 === next.more > 0 &&
    d.backlog === next.backlog &&
    d.onToggle === next.onToggle
  );
}

/** Die Arten im Bild: die beiden festen, dazu die, die der Graph hat; Reihenfolge der Legende. */
function Legend({ present }: { present: ReadonlySet<DepEdgeKind> }) {
  const kinds = (['depends_on', 'blocked_by', 'parent', 'start', 'merge'] as const).filter(
    (kind) => kind === 'depends_on' || kind === 'blocked_by' || present.has(kind),
  );
  return (
    <ul
      aria-label={m.legend}
      className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground"
    >
      {kinds.map((kind) => (
        <li key={kind} className="inline-flex items-center gap-1.5">
          <svg width="24" height="8" aria-hidden="true" className="shrink-0">
            <line
              x1="0"
              y1="4"
              x2="24"
              y2="4"
              stroke="currentColor"
              strokeWidth={WIDTH[kind]}
              strokeDasharray={DASH[kind]}
            />
          </svg>
          <span className="font-mono">{m.kind(kind)}</span>
        </li>
      ))}
    </ul>
  );
}

/** Was die Fläche vom Graphen braucht; `key` ändert sich nur mit Knoten und Kanten. */
export type FlowGraphData<N extends { id: string; kind?: string }> = {
  readonly key: string;
  readonly nodes: readonly N[];
  readonly edges: readonly DepEdge[];
  readonly more: number;
};

/**
 * Die Graph-Fläche beider Ansichten: Layout von oben nach unten, Schwenken, Zoomen, Sammelknoten
 * und Legende. Der Aufrufer gibt Renderer und Größe seiner Issue-Knoten hinein.
 */
export function FlowGraph<
  N extends { id: string; kind?: string },
  D extends Record<string, unknown>,
>(props: {
  graph: FlowGraphData<N>;
  /** Beschriftung der Fläche für Screenreader. */
  label: string;
  /**
   * Steht in der Mitte, wenn der eingepasste Graph unlesbar klein würde; `''` passt immer ein.
   */
  centre: string;
  /** Höhe der Fläche als Tailwind-Klasse; im Abschnitt Abhängigkeiten fest `h-96`. */
  frameClassName?: string;
  /** Größe der Knoten ohne Art (und des Sammelknotens); stabil (Modulebene), sonst rechnet das Layout bei jedem Render. */
  size: NodeSize;
  /** Renderer der Issue-Knoten; stabil (Modulebene), sonst baut xyflow alle Knoten neu ein. */
  renderer: ComponentType<NodeProps<FlowIssueNode<D>>>;
  /**
   * Renderer und Größe je Knotenart (`kind` am Knoten); ohne Eintrag gelten `renderer` und
   * `size`. Stabil (Modulebene) wie `renderer`. `issue` und `more` sind der Fläche vorbehalten,
   * Einträge dafür gelten nicht.
   */
  kinds?: Record<string, { size: NodeSize; renderer: ComponentType<NodeProps<FlowIssueNode<D>>> }>;
  /** Daten je Knoten; ein neuer Callback prüft alle Knoten neu, `same` hält die gleichen. */
  dataOf: (node: N) => D;
  /** Gleiche Daten: Das Knotenobjekt der letzten Runde bleibt, xyflow rendert es nicht neu. */
  same: (old: D, next: D) => boolean;
  /**
   * Startansicht nur bei neuem Wert; Default `graph.key` (heutiges Verhalten, dann trägt der
   * Rahmen nie `data-relayout`).
   */
  viewKey?: string;
  /**
   * Bei neuer Struktur und gleichem `viewKey` die Ansicht am Anker halten. Solange sie dahin
   * gleitet, trägt der Rahmen `data-gliding`; der Aufrufer gibt dazu den Übergang in
   * `frameClassName`, das Ende des Übergangs der Ansicht nimmt die Marke wieder ab.
   */
  anchor?: boolean;
}) {
  const {
    graph,
    label,
    centre,
    frameClassName = 'h-96',
    size,
    renderer,
    kinds,
    dataOf,
    same,
  } = props;
  const { viewKey = graph.key, anchor = false } = props;
  const theme = useResolvedTheme();
  const [gliding, setGliding] = useState(false);
  // Bei `prefers-reduced-motion` gleitet nichts, kein `transitionend` nähme die Marke wieder ab.
  // Ohne `matchMedia` (jsdom) gilt Bewegung als erlaubt.
  const glide = useCallback(
    (on: boolean) =>
      setGliding(
        on &&
          !(
            typeof window.matchMedia === 'function' &&
            window.matchMedia('(prefers-reduced-motion: reduce)').matches
          ),
      ),
    [],
  );
  // `data-relayout` am Rahmen: `a` und `b` im Wechsel bei jedem neuen Layout mit gleichem
  // `viewKey`, ohne Wert nach dem Einhängen und jeder Startansicht. Im selben Render wie die neuen
  // Knoten gesetzt, nicht aus einem Effekt: So gilt der Übergang, den der Aufrufer daran hängt,
  // schon für den Schritt, in dem die Knoten ihren Platz wechseln, und eine Startansicht schaltet
  // ihn ab, bevor sich ein Knoten bewegt. Ein Wert, kein Ereignis: nichts kann hängen bleiben.
  // Die Ansicht, die `StartView` zuletzt gesetzt hat. Davor gibt es keine Marke: Die Startansicht
  // käme erst nach dem neuen Layout und ließe die Kanten einmal einblenden.
  const placed = useRef<{ viewKey: string; positions: Positions } | null>(null);
  const [relayout, setRelayout] = useState({
    viewKey,
    key: graph.key,
    mark: undefined as 'a' | 'b' | undefined,
  });
  if (relayout.viewKey !== viewKey || relayout.key !== graph.key) {
    const mark =
      relayout.viewKey !== viewKey || placed.current === null
        ? undefined
        : relayout.mark === 'a'
          ? 'b'
          : 'a';
    setRelayout({ viewKey, key: graph.key, mark });
  }
  // xyflow warnt, wenn sich `nodeTypes` je Render ändert; der Renderer ist stabil.
  const nodeTypes = useMemo(
    () =>
      ({
        ...Object.fromEntries(Object.entries(kinds ?? {}).map(([k, v]) => [k, v.renderer])),
        issue: renderer,
        more: DepMoreNode,
      }) as NodeTypes,
    [renderer, kinds],
  );

  // Layout nur bei neuer Struktur; `key` fasst Knoten und Kanten zusammen, Titel und States
  // ändern ihn nicht.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `graph.key` ist der Auslöser, nicht `graph`.
  const sizeOf = useMemo(() => {
    const kindOf = new Map(graph.nodes.map((n) => [n.id, n.kind]));
    return (id: string): NodeSize => kindEntry(kinds, kindOf.get(id))?.size ?? size;
  }, [graph.key, size, kinds]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `sizeOf` ändert sich mit `graph.key`.
  const positions = useMemo(() => layoutDeps(graph, sizeOf), [sizeOf]);

  // Knotenobjekte der letzten Runde je ID: Die Modelle bauen bei jedem Patch alle Knoten neu,
  // auch für Issues, die der Patch nicht berührt. Ein unverändertes Knotenobjekt bleibt, sonst
  // renderte xyflow bei jedem Patch alle (bis zu 150) Knoten neu.
  const previous = useRef<ReadonlyMap<string, FlowNode<D>>>(new Map());
  const nodes = useMemo(() => {
    const at = (id: string) => positions.get(id) ?? { x: 0, y: 0 };
    const fixed = fixedOf(size);
    const last = previous.current;
    const out: FlowNode<D>[] = graph.nodes.map((node): FlowNode<D> => {
      const position = at(node.id);
      const old = last.get(node.id);
      const data = dataOf(node);
      // Eine Art ohne Eintrag in `kinds` ist ein Issue-Knoten.
      const kind =
        node.kind !== undefined && kindEntry(kinds, node.kind) !== undefined ? node.kind : 'issue';
      const nodeFixed = fixedOf(sizeOf(node.id));
      if (old?.type === kind && old.position === position && same(old.data as D, data)) {
        return old;
      }
      return {
        id: node.id,
        type: kind as 'issue',
        position,
        ...nodeFixed.size,
        handles: nodeFixed.handles,
        domAttributes: NO_ROLE_DESCRIPTION,
        data,
      };
    });
    if (graph.more > 0) {
      const position = at(DEP_MORE_ID);
      const old = last.get(DEP_MORE_ID);
      out.push(
        old?.type === 'more' && old.position === position && old.data.count === graph.more
          ? old
          : {
              id: DEP_MORE_ID,
              type: 'more',
              position,
              ...fixed.size,
              domAttributes: NO_ROLE_DESCRIPTION,
              data: { count: graph.more },
            },
      );
    }
    previous.current = new Map(out.map((n) => [n.id, n]));
    return out;
  }, [graph, positions, size, sizeOf, kinds, dataOf, same]);

  // Die Modelle bauen die Kanten bei jedem Aufruf neu; `key` ändert sich nur mit ihnen.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `graph.key` ist der Auslöser, nicht `graph.edges`.
  const edges = useMemo(
    (): Edge[] =>
      graph.edges.map(({ from, to, kind }) => ({
        id: `${from}>${to}:${kind}`,
        source: from,
        target: to,
        type: 'smoothstep',
        markerEnd: MARKER,
        style: { stroke: STROKE, strokeWidth: WIDTH[kind], strokeDasharray: DASH[kind] },
        ariaLabel: m.edge(from, m.kind(kind), to),
        domAttributes: NO_ROLE_DESCRIPTION,
      })),
    [graph.key],
  );

  return (
    <div className="flex flex-col gap-2">
      <div
        className={cn(frameClassName, 'overflow-hidden rounded-md border')}
        data-gliding={gliding || undefined}
        data-relayout={relayout.mark}
        onTransitionEnd={(e) => {
          if ((e.target as Element).classList.contains('react-flow__viewport')) setGliding(false);
        }}
      >
        <ReactFlow
          aria-label={label}
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          nodesDraggable={false}
          nodesConnectable={false}
          elementsSelectable={false}
          nodesFocusable={false}
          edgesFocusable={false}
          // Das Rad scrollt die Seite; gezoomt wird mit Strg und Rad oder per Pinch (beides
          // `zoomOnPinch`) und über die Steuerung. Eine Zoom-Taste wirkt bei
          // `preventScrolling={false}` nicht: xyflow zoomt das Rad dann nur mit `ctrlKey`.
          zoomOnScroll={false}
          preventScrolling={false}
          zoomActivationKeyCode={null}
          disableKeyboardA11y
          minZoom={MIN_ZOOM}
          forceColorMode={theme}
          ariaLabelConfig={ariaLabels()}
          style={THEME}
          // Der Hinweis auf xyflow bleibt; sein Link (#999, etwa 2,85:1) bekommt AA-Kontrast. Die
          // Regel steht in `@layer xyflow`, die nach den Layern von Tailwind deklariert wird und
          // darum Utilities schlägt; nur `!` kommt darüber. Als JSX-String, damit Tailwind
          // denselben Text sieht wie der Browser (`\_` hält den Unterstrich wörtlich).
          className="[&_.react-flow\_\_attribution_a]:text-muted-foreground!"
        >
          <StartView
            viewKey={viewKey}
            anchor={anchor}
            onGlide={glide}
            positions={positions}
            centre={centre}
            size={sizeOf}
            placed={placed}
          />
          <Controls showInteractive={false} fitViewOptions={FIT} />
        </ReactFlow>
      </div>
      <Legend present={new Set(graph.edges.map((e) => e.kind))} />
    </div>
  );
}

export function DepGraph(props: {
  graph: Graph;
  backlog: string;
  /**
   * Klappt einen Knoten auf oder zu. Muss stabil sein (etwa per `useCallback`): Ein neuer
   * Callback baut alle Knotenobjekte neu, und xyflow rendert jeden Knoten neu.
   */
  onToggle: (id: string) => void;
}) {
  const { graph, backlog, onToggle } = props;
  const centre = graph.nodes[0]?.id ?? '';
  const more = graph.more;
  const dataOf = useCallback(
    (node: DepNode): IssueNodeData => ({ node, backlog, more, onToggle }),
    [backlog, more, onToggle],
  );
  return (
    <FlowGraph
      graph={graph}
      label={m.graphLabel(centre)}
      centre={centre}
      size={DEP_NODE_SIZE}
      renderer={DepIssueNode}
      dataOf={dataOf}
      same={sameDepNode}
    />
  );
}
