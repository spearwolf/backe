/**
 * Prüfstand für die Knoten im Graphen des Tabs Loop: `LoopGraph` mit gegebenen Knoten, ohne Modell
 * und ohne Tab. Stubs und Aufräumen kommen aus `registerLoopViewHarness`.
 */
import { render } from '@testing-library/react';
import { vi } from 'vitest';
import type { DepEdge } from '../app/dep-graph.ts';
import type { LoopGraphNode } from '../app/loop-model.ts';
import { LoopGraph } from '../components/loop/LoopGraph.tsx';
import { clock, settle } from './loop-view.tsx';

export async function showGraph(nodes: LoopGraphNode[], edges: DepEdge[] = []) {
  const onSelect = vi.fn<(id: string) => void>();
  const tree = (graph: { nodes: LoopGraphNode[]; edges: DepEdge[]; more: number }) => (
    <LoopGraph graph={graph} selected={undefined} onSelect={onSelect} clock={clock} viewKey="k" />
  );
  const result = render(tree({ nodes, edges, more: 0 }));
  await settle();
  return { ...result, onSelect };
}
