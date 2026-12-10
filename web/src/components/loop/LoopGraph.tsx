/**
 * Einstieg des Graph-Chunks im Tab Loop (ui.md §2.18): dieselbe Graph-Fläche wie im Abschnitt
 * Abhängigkeiten (`FlowGraph`, ui.md §2.9.5) mit den Knoten des Loops. `LoopView` lädt das Modul
 * per `React.lazy`; nichts im Chunk des Tabs importiert es statisch, sonst zögen `@xyflow/react`
 * und dagre mit hinein.
 */
import { useCallback, useMemo } from 'react';
import type { DepEdge } from '../../app/dep-graph.ts';
import type { LoopGraphNode } from '../../app/loop-model.ts';
import type { Clock } from '../../lib/use-now.ts';
import { m } from '../../views/loop.messages.ts';
import { FlowGraph } from '../deps/DepGraph.tsx';
import { LOOP_DECISION_SIZE, LoopDecisionNode } from './LoopDecisionNode.tsx';
import { LOOP_MERGE_SIZE, LoopMergeNode } from './LoopMergeNode.tsx';
import { LOOP_NODE_SIZE, LoopIssueNode, type LoopNodeData, sameLoopNode } from './LoopNode.tsx';
import { LOOP_START_SIZE, LoopStartNode } from './LoopStartNode.tsx';

/**
 * Renderer und Größe der Knotenarten neben dem Issue. Eine Konstante: `FlowGraph` hält
 * `nodeTypes` und Layout an ihrer Identität, ein neues Objekt je Render hängte jeden Knoten neu ein.
 */
const KINDS = {
  start: { size: LOOP_START_SIZE, renderer: LoopStartNode },
  merge: { size: LOOP_MERGE_SIZE, renderer: LoopMergeNode },
  decision: { size: LOOP_DECISION_SIZE, renderer: LoopDecisionNode },
};

/**
 * Struktur des Graphen: Knoten mit Art (sie bestimmt die Größe), Kanten und Sammelknoten. Der Stand
 * eines Knotens zählt nicht: Ein Merge, der gemergt wird, verschiebt nichts.
 */
function structureKey(graph: { nodes: LoopGraphNode[]; edges: DepEdge[]; more: number }): string {
  return [
    graph.nodes.map((n) => `${n.kind}:${n.id}`).join(','),
    graph.edges.map((e) => `${e.from}>${e.to}:${e.kind}`).join(','),
    graph.more,
  ].join('|');
}

export function LoopGraph(props: {
  graph: { nodes: LoopGraphNode[]; edges: DepEdge[]; more: number };
  selected: string | undefined;
  /** Stabil (etwa per `useCallback`), sonst baut der Graph alle Knotenobjekte neu. */
  onSelect: (id: string) => void;
  clock: Clock;
  /**
   * Schicht und Filter: Nur ein neuer Wert setzt die Startansicht. Wächst der Graph, bleibt die
   * Ansicht, wo der Mensch sie hingestellt hat, und hält den Knoten nahe der Bildmitte fest.
   */
  viewKey: string;
}) {
  const { graph, selected, onSelect, clock, viewKey } = props;
  // Layout und DOM bekommen Knoten und Kanten in fester Reihenfolge, nicht in der des Modells
  // (offen, erledigt nach Zeit, Kontext): Wird ein Issue erledigt, wechselte es dort den Platz,
  // dagre rechnete neu, obwohl Knoten und Kanten dieselben sind, und React hängte sein Element um,
  // das dann ohne Übergang springt. Die Reihenfolge des Modells gilt nur für die Knotengrenze.
  const flow = useMemo(() => {
    const nodes = graph.nodes.toSorted((a, b) => a.id.localeCompare(b.id));
    const edges = graph.edges.toSorted(
      (a, b) =>
        a.from.localeCompare(b.from) || a.to.localeCompare(b.to) || a.kind.localeCompare(b.kind),
    );
    const sorted = { nodes, edges, more: graph.more };
    return { ...sorted, key: structureKey(sorted) };
  }, [graph]);
  const dataOf = useCallback(
    (node: LoopGraphNode): LoopNodeData => ({
      node,
      sig: JSON.stringify(node),
      selected: node.id === selected,
      onSelect,
      clock,
    }),
    [selected, onSelect, clock],
  );
  // Wird der eingepasste Graph unlesbar, steht das erste Issue mit laufender Phase in der Mitte;
  // ohne eines bleibt er eingepasst. Die Reihenfolge des Bereichs allein sagt nichts darüber, was
  // gerade wichtig ist.
  const centre =
    graph.nodes.find((n) => n.kind === 'issue' && n.phaseStartedAt !== undefined)?.id ?? '';
  return (
    <FlowGraph
      graph={flow}
      label={m.graphLabel}
      centre={centre}
      // Hauptansicht des Tabs (ui.md §2.18): so hoch wie lesbar, nicht die feste Höhe des
      // Abschnitts Abhängigkeiten. Nach neuem Layout bei gleicher Ansicht (`data-relayout`)
      // gleiten die Knoten an ihren Platz und die Ansicht, solange sie dem Anker folgt
      // (`data-gliding`), im selben Takt mit: So steht der Anker still. Die Kanten folgen keinem
      // Übergang; sie bleiben verborgen, bis die Knoten stehen (Keyframes in `styles.css`). Eine
      // Startansicht nimmt `data-relayout` ab: Alles steht sofort an seinem Platz. Immer gleiten
      // darf die Ansicht nicht, sonst hinkte sie jedem Schwenken und Zoomen nach. Alles nur mit
      // `motion-safe:`, bei `prefers-reduced-motion` springt alles.
      frameClassName="h-[min(70vh,48rem)] min-h-80 motion-safe:data-relayout:[&_.react-flow\_\_node]:[transition:transform_200ms] motion-safe:data-[relayout=a]:[&_.react-flow\_\_edges]:animate-[loop-edges-a_320ms] motion-safe:data-[relayout=b]:[&_.react-flow\_\_edges]:animate-[loop-edges-b_320ms] motion-safe:data-gliding:[&_.react-flow\_\_viewport]:[transition:transform_200ms]"
      size={LOOP_NODE_SIZE}
      renderer={LoopIssueNode}
      kinds={KINDS}
      dataOf={dataOf}
      same={sameLoopNode}
      viewKey={viewKey}
      anchor
    />
  );
}
