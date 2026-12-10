/**
 * Der Start der gezeigten Schicht im Graphen des Tabs Loop (ui.md §2.18): ein Kreis mit Icon, daneben
 * die Startzeit; Datum, Aufträge und UUID im Titel und für Screenreader. Er hat keinen Klick.
 */
import type { NodeProps } from '@xyflow/react';
import { Play } from 'lucide-react';
import { formatDate, formatTime } from '../../lib/format.ts';
import { m } from '../../views/loop.messages.ts';
import type { FlowIssueNode } from '../deps/DepGraph.tsx';
import { Handles } from '../deps/DepNode.tsx';
import type { NodeSize } from '../deps/dep-layout.ts';
import type { LoopNodeData } from './LoopNode.tsx';

/**
 * Breit genug für die längste Uhrzeit der Locale: `Start 10:14:00 AM` braucht in Chromium 94 px, bei
 * 160 px Breite blieben genau 94 px, ohne jeden Rand für eine andere Schrift.
 */
export const LOOP_START_SIZE: NodeSize = { width: 176, height: 56 };

export function LoopStartNode({ data }: NodeProps<FlowIssueNode<LoopNodeData>>) {
  const { node } = data;
  if (node.kind !== 'start') return null;
  const title = m.shiftLabel(formatDate(node.at), node.orders.join(', '), node.shift);
  return (
    <div
      data-loop-start=""
      title={title}
      className="flex h-full w-full items-center gap-2 rounded-full border bg-card px-2 text-xs text-card-foreground"
    >
      <Handles />
      <span className="flex size-10 shrink-0 items-center justify-center rounded-full border-2 border-foreground">
        <Play className="size-4" aria-hidden="true" />
      </span>
      <span className="min-w-0 truncate font-medium">{m.startAt(formatTime(node.at))}</span>
      <span className="sr-only">{title}</span>
    </div>
  );
}
