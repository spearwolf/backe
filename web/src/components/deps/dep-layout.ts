import dagre from '@dagrejs/dagre';
import type { DepEdge } from '../../app/dep-graph.ts';

export const DEP_NODE_WIDTH = 224;
export const DEP_NODE_HEIGHT = 64;
/** Maße eines Knotens; jeder Graph hat eine feste Größe für alle seine Knoten. */
export type NodeSize = { readonly width: number; readonly height: number };
export const DEP_NODE_SIZE: NodeSize = { width: DEP_NODE_WIDTH, height: DEP_NODE_HEIGHT };
/** Ein Maß für alle Knoten oder eines je Knoten (Knotenarten mit eigener Größe). */
export type SizeOf = NodeSize | ((id: string) => NodeSize);
export const sizeFn = (size: SizeOf): ((id: string) => NodeSize) =>
  typeof size === 'function' ? size : () => size;
/** Id des Sammelknotens; kann keine Issue-ID sein. */
export const DEP_MORE_ID = '…more';

const RANK_SEP = 56;

/**
 * Schichtet den Graphen von oben nach unten (Voraussetzungen oben, Abhängige unten).
 * Mehrfachkanten heißen nach ihrer Art, damit zwei Arten zwischen demselben Paar
 * nebeneinander bestehen. Rückgabe: linke obere Ecken (dagre liefert Mittelpunkte).
 *
 * Der Sammelknoten steht nicht im dagre-Graphen, sondern danach eine Ebene unter dem
 * untersten Knoten, genau unter der Mitte. Als Knoten mit Layout-Kante an der Mitte landete er
 * in der Reihe der ersten Abhängigen oder (mit `minlen: 2`) über einen Hilfsknoten am Ende
 * dieser Reihe, bei 150 Knoten jeweils weit seitlich und außer Sicht.
 */
export function layoutDeps(
  graph: {
    readonly nodes: readonly { id: string }[];
    readonly edges: readonly DepEdge[];
    readonly more: number;
  },
  size: SizeOf = DEP_NODE_SIZE,
): ReadonlyMap<string, { x: number; y: number }> {
  const sizeOf = sizeFn(size);
  const g = new dagre.graphlib.Graph({ multigraph: true });
  g.setGraph({ rankdir: 'TB', nodesep: 24, ranksep: RANK_SEP });
  g.setDefaultEdgeLabel(() => ({}));

  for (const n of graph.nodes) g.setNode(n.id, { ...sizeOf(n.id) }); // dagre schreibt x und y ins Label
  for (const e of graph.edges) g.setEdge(e.from, e.to, {}, e.kind);

  dagre.layout(g);

  const out = new Map<string, { x: number; y: number }>();
  for (const id of g.nodes()) {
    const p = g.node(id);
    const { width, height } = sizeOf(id);
    out.set(id, { x: p.x - width / 2, y: p.y - height / 2 });
  }

  // `depGraph` liefert die Mitte immer als ersten Knoten, der Tab Loop das erste Issue seines
  // Bereichs; ohne Knoten gibt es nichts anzuhängen.
  const centre = graph.nodes[0] && out.get(graph.nodes[0].id);
  if (graph.more > 0 && centre !== undefined) {
    const bottom = Math.max(...[...out].map(([id, p]) => p.y + sizeOf(id).height));
    out.set(DEP_MORE_ID, { x: centre.x, y: bottom + RANK_SEP });
  }
  return out;
}
