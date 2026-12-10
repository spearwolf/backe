/**
 * Eine Entscheidung im Graphen des Tabs Loop (ui.md §2.18): abgerundet, mit Fragezeichen, Art
 * (Rückfrage oder Entscheidung), ID, Titel und der Zeile ihres Stands, wer dran ist oder war, in
 * Icon, Text und Farbe. Ein Klick öffnet ihre Schnellansicht.
 */
import type { NodeProps } from '@xyflow/react';
import {
  Ban,
  Check,
  CircleX,
  Forward,
  Hourglass,
  type LucideIcon,
  MessageCircleQuestion,
  MessageCircleReply,
  RotateCcw,
  User,
} from 'lucide-react';
import { useId } from 'react';
import { ageSince } from '../../app/loop-format.ts';
import type { DecisionNode, DecisionStand } from '../../app/loop-model.ts';
import { type Clock, useNow } from '../../lib/use-now.ts';
import { cn } from '../../lib/utils.ts';
import { m } from '../../views/loop.messages.ts';
import type { FlowIssueNode } from '../deps/DepGraph.tsx';
import { Handles, POINTER, useReveal } from '../deps/DepNode.tsx';
import type { NodeSize } from '../deps/dep-layout.ts';
import type { LoopNodeData } from './LoopNode.tsx';
import { StatusIcon, settledStamp } from './loop-badges.tsx';
import { FLASH_CLASS, useFlashOnChange } from './use-flash.ts';

export const LOOP_DECISION_SIZE: NodeSize = { width: 288, height: 84 };

// Farben wie die Töne (ui.md §2.13): Lila »die Backstube arbeitet«, Bernstein »du bist dran«, sonst
// gedämpft; erledigte zusätzlich abgeschwächt wie ein erledigtes Issue.
const BRAND = 'border-l-brand [--tone:var(--brand)]';
const YOU = 'border-l-attention [--tone:var(--attention)]';
const MUTED = 'border-l-muted-foreground [--tone:var(--muted-foreground)]';

/**
 * Icon, Farbe und Text je Stand; `undefined` als Icon: das drehende von `StatusIcon`, wie beim
 * laufenden Merge, denn die Backstube arbeitet.
 */
const STANDS: Record<
  DecisionStand,
  { icon: LucideIcon | undefined; color: string; text: (n: DecisionNode) => string }
> = {
  triage: { icon: undefined, color: BRAND, text: (n) => m.decisionTriage(n.who) },
  vetoed: { icon: RotateCcw, color: MUTED, text: () => m.decisionVetoed },
  pending: { icon: Hourglass, color: MUTED, text: () => m.decisionPending },
  escalated: { icon: Forward, color: YOU, text: () => m.decisionEscalated },
  answer: { icon: MessageCircleReply, color: YOU, text: () => m.toneAnswer },
  other: { icon: User, color: MUTED, text: (n) => m.toneDecision(n.who) },
  triaged: { icon: Check, color: MUTED, text: (n) => m.decisionByTriage(n.chosen ?? '') },
  invalid: { icon: CircleX, color: MUTED, text: () => m.decisionByTriage(m.triageInvalid) },
  cancelled: { icon: Ban, color: MUTED, text: () => m.outcomeCancelled },
  answered: { icon: Check, color: MUTED, text: (n) => m.decisionAnswered(n.chosen ?? '', n.who) },
};

/** Wie lange der Lauf der Triage schon prüft; eigene Komponente, nur sie rendert im Takt der Uhr. */
function Since({ since, clock }: { since: string; clock: Clock }) {
  const age = ageSince(since, useNow(clock));
  return age === undefined ? null : ` · ${age}`;
}

export function LoopDecisionNode(props: NodeProps<FlowIssueNode<LoopNodeData>>) {
  const { data, positionAbsoluteX, positionAbsoluteY } = props;
  const { node, sig, selected, onSelect, clock } = data;
  const reveal = useReveal(
    positionAbsoluteX,
    positionAbsoluteY,
    props.width ?? LOOP_DECISION_SIZE.width,
    props.height ?? LOOP_DECISION_SIZE.height,
  );
  const flash = useFlashOnChange(sig);
  const standId = useId();
  if (node.kind !== 'decision') return null;
  const { icon: Icon, color, text } = STANDS[node.stand];
  const stamp = node.at === undefined ? undefined : settledStamp(undefined, node.at);
  const dim = node.faded ? 'text-muted-foreground' : undefined;

  return (
    <div
      data-loop-node={node.id}
      data-stand={node.stand}
      data-live={flash ? 'fresh' : undefined}
      aria-current={selected ? 'true' : undefined}
      style={POINTER}
      className={cn(
        'relative flex h-full w-full flex-col justify-center gap-0.5 overflow-hidden rounded-2xl border border-l-4 bg-card px-3 py-1.5 text-xs text-card-foreground transition-colors duration-300',
        color,
        node.faded && 'border-dashed',
        selected && 'ring-2 ring-foreground',
        flash && FLASH_CLASS,
      )}
    >
      <Handles />
      {/* Der Knopf deckt mit `after:` den ganzen Knoten ab: Ein Klick irgendwo wählt ihn aus. Der
          Fokusring liegt innen, `overflow-hidden` schnitte einen äußeren ab; die Zeile des Stands
          beschreibt den Knopf, so hört auch, wer per Tab durch den Graphen geht, wer dran ist. */}
      <button
        type="button"
        onClick={() => onSelect(node.id)}
        onFocus={reveal}
        aria-describedby={standId}
        className="nopan flex min-w-0 flex-col items-stretch gap-0.5 rounded-sm text-left outline-none after:absolute after:inset-0 after:rounded-2xl focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset"
      >
        <span className={cn('flex min-w-0 items-center gap-1.5 whitespace-nowrap', dim)}>
          <MessageCircleQuestion className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="font-medium">
            {node.question ? m.decisionQuestion : m.attentionDecision}
          </span>
          <span className="truncate font-mono">{node.id}</span>
        </span>
        {node.title === undefined ? (
          <span className="text-sm italic text-muted-foreground">{m.missing}</span>
        ) : (
          <span className={cn('min-w-0 truncate text-sm', dim)} title={node.title}>
            {node.title}
          </span>
        )}
      </button>
      <span
        id={standId}
        data-stand-line=""
        title={stamp?.title}
        className="inline-flex min-w-0 items-center gap-1 font-medium text-(--tone)"
      >
        {Icon === undefined ? (
          <StatusIcon status="running" />
        ) : (
          <Icon className="size-3.5 shrink-0" aria-hidden="true" />
        )}
        <span className="min-w-0 truncate">
          {text(node)}
          {node.stand === 'triage' && node.since !== undefined && (
            <Since since={node.since} clock={clock} />
          )}
          {stamp !== undefined && ` · ${stamp.text}`}
        </span>
      </span>
    </div>
  );
}
