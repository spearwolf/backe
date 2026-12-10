/**
 * Der Merge eines Issues im Graphen des Tabs Loop (ui.md §2.18): ein Kreis mit dem Icon seines
 * Stands, daneben der Stand als Text, bei mehreren Versuchen mit Zähler am Kreis. Ein Klick öffnet
 * die Schnellansicht des Issues.
 */
import type { NodeProps } from '@xyflow/react';
import { CircleX, GitMerge, ListOrdered, type LucideIcon, Undo2 } from 'lucide-react';
import { shortSha } from '../../app/loop-format.ts';
import type { MergeNode } from '../../app/loop-model.ts';
import { formatTime } from '../../lib/format.ts';
import { cn } from '../../lib/utils.ts';
import { m } from '../../views/loop.messages.ts';
import type { FlowIssueNode } from '../deps/DepGraph.tsx';
import { Handles, POINTER, useReveal } from '../deps/DepNode.tsx';
import type { NodeSize } from '../deps/dep-layout.ts';
import type { LoopNodeData } from './LoopNode.tsx';
import { StatusIcon } from './loop-badges.tsx';
import { FLASH_CLASS, useFlashOnChange } from './use-flash.ts';

export const LOOP_MERGE_SIZE: NodeSize = { width: 224, height: 56 };

const time = (n: MergeNode) => (n.at === undefined ? undefined : formatTime(n.at));
/** Ziel, Commit und Zeit eines beendeten Merges. */
const landed = (n: MergeNode) =>
  [n.target, shortSha(n.sha), time(n)].filter((part) => part !== undefined).join(' · ');
/** Grund, Versuch und Zeit eines gescheiterten Merges (ui.md §2.18). */
const failed = (n: MergeNode, reason: string) =>
  [m.mergeAttempt(reason, n.attempts), time(n)].filter((part) => part !== undefined).join(' · ');

// Farben wie die Töne (ui.md §2.13): Lila »die Backstube arbeitet«, Rot »gescheitert«, gemergt
// ohne Akzent, wartend und zurückgenommen gedämpft.
const MUTED = '[--tone:var(--muted-foreground)]';
const FAILED = '[--tone:var(--destructive)]';

/**
 * Icon, Farbe und Text je Stand; `undefined` als Icon: das drehende von `StatusIcon`. `counted`:
 * Der Text nennt den Versuch schon, der Knopf zählt die Versuche nicht noch einmal.
 */
const STATES: Record<
  MergeNode['state'],
  {
    icon: LucideIcon | undefined;
    color: string;
    text: (n: MergeNode) => string;
    counted?: true;
  }
> = {
  queued: { icon: ListOrdered, color: MUTED, text: (n) => m.mergeQueue(n.position) },
  running: {
    icon: undefined,
    color: '[--tone:var(--brand)]',
    text: (n) => n.step ?? m.statusRunning,
  },
  merged: { icon: GitMerge, color: '[--tone:var(--foreground)]', text: landed },
  conflict: {
    icon: CircleX,
    color: FAILED,
    text: (n) => failed(n, m.kindConflict),
    counted: true,
  },
  verify_failed: {
    icon: CircleX,
    color: FAILED,
    text: (n) => failed(n, m.kindVerifyFailed),
    counted: true,
  },
  push_rejected: {
    icon: CircleX,
    color: FAILED,
    text: (n) => failed(n, m.stepPushRejected),
    counted: true,
  },
  // Gestrichelt und gedämpft wie Erledigtes, mit eigenem Icon: Es sieht nie nach einem Merge aus.
  reverted: { icon: Undo2, color: MUTED, text: (n) => `${m.mergeReverted} · ${landed(n)}` },
};

export function LoopMergeNode(props: NodeProps<FlowIssueNode<LoopNodeData>>) {
  const { data, positionAbsoluteX, positionAbsoluteY } = props;
  const { node, sig, onSelect } = data;
  const reveal = useReveal(
    positionAbsoluteX,
    positionAbsoluteY,
    props.width ?? LOOP_MERGE_SIZE.width,
    props.height ?? LOOP_MERGE_SIZE.height,
  );
  const flash = useFlashOnChange(sig);
  if (node.kind !== 'merge') return null;
  const { icon: Icon, color, text, counted } = STATES[node.state];
  const label = text(node);
  const landing = node.state === 'merged' || node.state === 'reverted';
  const tail = [shortSha(node.sha), time(node)].filter((part) => part !== undefined).join(' · ');
  return (
    <div
      data-loop-merge={node.issue}
      data-state={node.state}
      data-live={flash ? 'fresh' : undefined}
      style={POINTER}
      className={cn(
        'relative flex h-full w-full items-center rounded-full border bg-card px-2 text-xs text-card-foreground transition-colors duration-300',
        color,
        node.state === 'reverted' && 'border-dashed',
        flash && FLASH_CLASS,
      )}
    >
      <Handles />
      {/* Der Knopf deckt mit `after:` den ganzen Knoten ab: Ein Klick irgendwo wählt das Issue. */}
      <button
        type="button"
        onClick={() => onSelect(node.issue)}
        onFocus={reveal}
        className="nopan flex min-w-0 items-center gap-2 rounded-full text-left outline-none after:absolute after:inset-0 after:rounded-full focus-visible:after:ring-2 focus-visible:after:ring-ring"
      >
        <span className="relative flex size-10 shrink-0 items-center justify-center rounded-full border-2 border-(--tone) text-(--tone)">
          {Icon === undefined ? (
            <StatusIcon status="running" className="size-4" />
          ) : (
            <Icon className="size-4" aria-hidden="true" />
          )}
          {node.attempts > 1 && (
            <span
              aria-hidden="true"
              className="absolute -top-1 -right-1 rounded-full border bg-card px-1 text-[10px] leading-4 text-card-foreground"
            >
              {node.attempts}
            </span>
          )}
        </span>
        <span className="sr-only">
          {`${m.mergeOf(node.issue, counted ? undefined : node.attempts)} ${label}`}
        </span>
        <span
          data-merge-label=""
          title={label}
          aria-hidden="true"
          className={cn(
            'min-w-0 font-medium text-(--tone)',
            landing ? 'flex flex-col' : 'line-clamp-2 break-words',
          )}
        >
          {landing ? (
            <>
              {node.state === 'reverted' && <span>{m.mergeReverted}</span>}
              {/* Wird es eng, kürzt der Branch; Commit und Zeit bleiben stehen, der Titel trägt alles. */}
              <span className="flex min-w-0 whitespace-nowrap">
                <span className="truncate">{node.target}</span>
                {tail !== '' && <span className="shrink-0 whitespace-pre">{` · ${tail}`}</span>}
              </span>
            </>
          ) : (
            label
          )}
        </span>
      </button>
    </div>
  );
}
