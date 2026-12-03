/**
 * Icon und Text für Status und Marken im Tab Loop (ui.md §2.18, §2.13): Graph, Liste, Details und
 * »Braucht dich« zeigen dieselben Zeichen. Nie nur Farbe.
 */
import type { AttentionKind, RunStatus } from '@backe/loop/read-model-types.ts';
import {
  Activity,
  Ban,
  Check,
  CirclePause,
  CircleX,
  Clock,
  GitMerge,
  Hourglass,
  ListOrdered,
  LoaderCircle,
  type LucideIcon,
  MessageCircleQuestion,
  MessageCircleReply,
  OctagonX,
  ShieldAlert,
  TriangleAlert,
} from 'lucide-react';
import type { LoopMark, LoopTone } from '../../app/loop-model.ts';
import { useReducedMotion } from '../../lib/use-reduced-motion.ts';
import { cn } from '../../lib/utils.ts';
import { m } from '../../views/loop.messages.ts';

type Badge = { icon: LucideIcon; label: () => string };

export const ATTENTION_KINDS: Record<AttentionKind, Badge> = {
  escalated: { icon: TriangleAlert, label: () => m.attentionEscalated },
  stalled: { icon: Hourglass, label: () => m.attentionStalled },
  decision: { icon: MessageCircleQuestion, label: () => m.attentionDecision },
  merge_approval: { icon: GitMerge, label: () => m.attentionMergeApproval },
  on_hold: { icon: CirclePause, label: () => m.attentionOnHold },
  allowlist: { icon: ShieldAlert, label: () => m.attentionAllowlist },
};

/**
 * Ton eines Knotens: Icon, Text und Farbe zusammen (ui.md §2.13). Lila heißt »die Backstube
 * arbeitet«, Bernstein »du bist dran«, Rot »gescheitert«; erledigt und ruhend haben keinen Ton.
 */
export const TONES: Partial<
  Record<
    LoopTone,
    { icon: LucideIcon; label: (waitsOn: readonly string[]) => string; color: string }
  >
> = {
  working: {
    icon: Activity,
    label: () => m.toneWorking,
    color: 'border-l-brand bg-brand/10 [--tone:var(--brand)]',
  },
  answer: {
    icon: MessageCircleReply,
    label: () => m.toneAnswer,
    color: 'border-l-attention bg-attention/15 [--tone:var(--attention)]',
  },
  needs_you: {
    icon: TriangleAlert,
    label: () => m.toneNeedsYou,
    color: 'border-l-attention bg-attention/15 [--tone:var(--attention)]',
  },
  waiting: {
    icon: Hourglass,
    label: (ids) => m.toneWaiting(ids.join(', ')),
    color: 'border-l-attention/60 [--tone:var(--attention)]',
  },
  failed: {
    icon: CircleX,
    label: () => m.toneFailed,
    color: 'border-l-destructive bg-destructive/10 [--tone:var(--destructive)]',
  },
};

/** Status einer Phase (`backstube.status`) und eines Laufs; `killed` kennt nur der Lauf. */
export const STATUSES: Record<RunStatus, Badge> = {
  running: { icon: LoaderCircle, label: () => m.statusRunning },
  waiting: { icon: Clock, label: () => m.statusWaiting },
  done: { icon: Check, label: () => m.statusDone },
  failed: { icon: CircleX, label: () => m.statusFailed },
  stalled: { icon: Hourglass, label: () => m.statusStalled },
  killed: { icon: OctagonX, label: () => m.statusKilled },
};

/**
 * Das Icon eines Status. Das einer laufenden Phase dreht sich langsam, außer bei
 * `prefers-reduced-motion`; `data-motion` trägt dasselbe für Tests und Hilfsmittel.
 */
export function StatusIcon({ status, className }: { status: RunStatus; className?: string }) {
  const reduced = useReducedMotion();
  const Icon = STATUSES[status].icon;
  if (status !== 'running') {
    return <Icon className={cn('size-3.5 shrink-0', className)} aria-hidden="true" />;
  }
  const moving = !reduced;
  return (
    <Icon
      data-running-icon=""
      data-motion={moving ? 'on' : 'off'}
      className={cn(
        'size-3.5 shrink-0',
        moving && 'animate-spin [animation-duration:2.5s] motion-reduce:animate-none',
        className,
      )}
      aria-hidden="true"
    />
  );
}

export function StatusLabel({ status }: { status: RunStatus }) {
  return (
    <span className="inline-flex items-center gap-1">
      <StatusIcon status={status} />
      {STATUSES[status].label()}
    </span>
  );
}

function markBadge(mark: LoopMark): { icon: LucideIcon; text: string } {
  switch (mark.kind) {
    case 'blocked':
      return { icon: Ban, text: m.markBlocked };
    case 'queued':
      return { icon: ListOrdered, text: m.markQueued(mark.position, mark.repo) };
    default: {
      const { icon, label } = ATTENTION_KINDS[mark.kind];
      return { icon, text: label() };
    }
  }
}

const markKey = (mark: LoopMark) =>
  mark.kind === 'queued' ? `queued:${mark.repo}:${mark.position}` : mark.kind;

/** Die Marken eines Issues als Liste; ohne Marken nichts. */
export function MarkList({ marks, className }: { marks: readonly LoopMark[]; className?: string }) {
  if (marks.length === 0) return null;
  return (
    <ul aria-label={m.colMarks} className={cn('flex flex-wrap gap-x-2 gap-y-0.5', className)}>
      {marks.map((mark) => {
        const { icon: Icon, text } = markBadge(mark);
        return (
          <li key={markKey(mark)} className="inline-flex items-center gap-1">
            <Icon className="size-3.5 shrink-0" aria-hidden="true" />
            {text}
          </li>
        );
      })}
    </ul>
  );
}
