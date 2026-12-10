/**
 * Icon und Text für Status und Marken im Tab Loop (ui.md §2.18, §2.13): Graph, Liste, Details und
 * »Braucht dich« zeigen dieselben Zeichen. Nie nur Farbe.
 */
import type { StepOutcome } from '@backe/loop/course.ts';
import type { PhaseStatus } from '@backe/loop/issue-view.ts';
import type { AttentionKind, RunStatus } from '@backe/loop/read-model-types.ts';
import {
  Activity,
  Ban,
  Check,
  Circle,
  CircleDot,
  CirclePause,
  CircleX,
  Clock,
  Forward,
  GitMerge,
  Hourglass,
  ListOrdered,
  LoaderCircle,
  type LucideIcon,
  MessageCircleQuestion,
  MessageCircleReply,
  OctagonX,
  RotateCcw,
  ScanSearch,
  ShieldAlert,
  TriangleAlert,
  User,
} from 'lucide-react';
import type {
  DecisionNode,
  DecisionStand,
  LoopMark,
  LoopNode,
  LoopTone,
  StepperPhase,
} from '../../app/loop-model.ts';
import { formatDate, formatTime } from '../../lib/format.ts';
import { useReducedMotion } from '../../lib/use-reduced-motion.ts';
import { cn } from '../../lib/utils.ts';
import { m } from '../../views/loop.messages.ts';

type Badge = { icon: LucideIcon; label: () => string };

export const ATTENTION_KINDS: Record<AttentionKind, Badge> = {
  escalated: { icon: TriangleAlert, label: () => m.attentionEscalated },
  stalled: { icon: Hourglass, label: () => m.attentionStalled },
  decision: { icon: MessageCircleQuestion, label: () => m.attentionDecision },
  on_hold: { icon: CirclePause, label: () => m.attentionOnHold },
  allowlist: { icon: ShieldAlert, label: () => m.attentionAllowlist },
};

/**
 * Ton eines Knotens: Icon, Text und Farbe zusammen (ui.md §2.13). Lila heißt »die Backstube
 * arbeitet«, Bernstein »du bist dran«, Rot »gescheitert«; erledigt und ruhend haben keinen Ton.
 * Die Farbe trägt der linke Rand, nie eine getönte Fläche: Auf ihr hielten Ton und gedämpfter
 * Text im hellen Theme kein AA mehr.
 */
export const TONES: Partial<
  Record<
    LoopTone,
    {
      icon: LucideIcon;
      label: (node: Pick<LoopNode, 'waitsOn' | 'assignee'>) => string;
      color: string;
    }
  >
> = {
  working: {
    icon: Activity,
    label: () => m.toneWorking,
    color: 'border-l-brand [--tone:var(--brand)]',
  },
  answer: {
    icon: MessageCircleReply,
    label: () => m.toneAnswer,
    color: 'border-l-attention [--tone:var(--attention)]',
  },
  // Ohne Akzent: Bernstein heißt »du bist dran« (ui.md §2.13); sie nennt, wer dran ist.
  decision: {
    icon: MessageCircleReply,
    label: (n) => m.toneDecision(n.assignee),
    color: 'border-l-muted-foreground [--tone:var(--foreground)]',
  },
  needs_you: {
    icon: TriangleAlert,
    label: () => m.toneNeedsYou,
    color: 'border-l-attention [--tone:var(--attention)]',
  },
  // Ohne Akzent: Die Backstube startet die Phase selbst neu oder eskaliert sie.
  stalled: {
    icon: Hourglass,
    label: () => m.attentionStalled,
    color: 'border-l-muted-foreground [--tone:var(--foreground)]',
  },
  waiting: {
    icon: Hourglass,
    label: (n) => m.toneWaiting((n.waitsOn ?? []).join(', ')),
    color: 'border-l-attention/60 [--tone:var(--attention)]',
  },
  // Lila: An den Fragen arbeitet die Backstube selbst (backstube.md §2.10.3).
  triage: {
    icon: ScanSearch,
    label: (n) => m.toneTriage((n.waitsOn ?? []).join(', ')),
    color: 'border-l-brand [--tone:var(--brand)]',
  },
  failed: {
    icon: CircleX,
    label: () => m.toneFailed,
    color: 'border-l-destructive [--tone:var(--destructive)]',
  },
};

/** Status einer Phase (`backstube.status`) und eines Laufs; `killed` kennt nur der Lauf. */
export const STATUSES: Record<RunStatus | PhaseStatus, Badge> = {
  running: { icon: LoaderCircle, label: () => m.statusRunning },
  waiting: { icon: Clock, label: () => m.statusWaiting },
  asking: { icon: MessageCircleQuestion, label: () => m.statusAsking },
  parked: { icon: CirclePause, label: () => m.statusParked },
  done: { icon: Check, label: () => m.statusDone },
  failed: { icon: CircleX, label: () => m.statusFailed },
  stalled: { icon: Hourglass, label: () => m.statusStalled },
  killed: { icon: OctagonX, label: () => m.statusKilled },
};

/** Langsames Drehen dessen, was läuft; nie bei `prefers-reduced-motion`. */
const SPIN = 'animate-spin [animation-duration:2.5s] motion-reduce:animate-none';

/**
 * Das Icon eines Status. Das einer laufenden Phase dreht sich langsam, außer bei
 * `prefers-reduced-motion`; `data-motion` trägt dasselbe für Tests und Hilfsmittel.
 */
export function StatusIcon({
  status,
  className,
}: {
  status: RunStatus | PhaseStatus;
  className?: string;
}) {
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
      className={cn('size-3.5 shrink-0', moving && SPIN, className)}
      aria-hidden="true"
    />
  );
}

export function StatusLabel({ status }: { status: RunStatus | PhaseStatus }) {
  return (
    <span className="inline-flex items-center gap-1">
      <StatusIcon status={status} />
      {STATUSES[status].label()}
    </span>
  );
}

// Farben wie die Töne (ui.md §2.13): Lila »die Backstube arbeitet«, Bernstein »du bist dran«, sonst
// gedämpft; erledigte zusätzlich abgeschwächt wie ein erledigtes Issue.
const BRAND = 'border-l-brand [--tone:var(--brand)]';
const YOU = 'border-l-attention [--tone:var(--attention)]';
const MUTED = 'border-l-muted-foreground [--tone:var(--muted-foreground)]';

/**
 * Icon, Farbe und Text je Stand einer Entscheidung (ui.md §2.18), für Knoten und Liste; `undefined`
 * als Icon: das drehende von `StatusIcon`, wie beim laufenden Merge, denn die Backstube arbeitet.
 */
export const DECISION_STANDS: Record<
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

export function StandIcon({ stand }: { stand: DecisionStand }) {
  const Icon = DECISION_STANDS[stand].icon;
  if (Icon === undefined) return <StatusIcon status="running" />;
  return <Icon className="size-3.5 shrink-0" aria-hidden="true" />;
}

/** Der Stand einer Entscheidung als Icon und Text, wie die Zeile ihres Knotens. */
export function StandLabel({ node }: { node: DecisionNode }) {
  return (
    <span className="inline-flex items-center gap-1">
      <StandIcon stand={node.stand} />
      {DECISION_STANDS[node.stand].text(node)}
    </span>
  );
}

function markBadge(mark: LoopMark): { icon: LucideIcon; text: string } {
  switch (mark.kind) {
    case 'blocked':
      return { icon: Ban, text: m.markBlocked };
    case 'queued':
      return { icon: ListOrdered, text: m.markQueued(mark.position, mark.repo) };
    case 'merging':
      return { icon: GitMerge, text: m.markMerging(mark.repo, mark.step) };
    default: {
      const { icon, label } = ATTENTION_KINDS[mark.kind];
      return { icon, text: label() };
    }
  }
}

function markKey(mark: LoopMark): string {
  if (mark.kind === 'queued') return `queued:${mark.repo}:${mark.position}`;
  return mark.kind === 'merging' ? `merging:${mark.repo}` : mark.kind;
}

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

/**
 * Zeichen und Text je Ausgang eines Schritts (ui.md §2.18): Die Merge-Ausgänge lesen sich wie
 * erledigt, gescheitert und läuft. Text, kein Icon: Mehrere Zeichen stehen hintereinander. `↩`
 * trägt den Textselektor U+FE0E, sonst malt Chromium es als farbiges Emoji.
 */
export const STEP_OUTCOMES: Record<StepOutcome, { mark: string; label: () => string }> = {
  done: { mark: '●', label: () => m.statusDone },
  rejected: { mark: '↩\uFE0E', label: () => m.stepRejected },
  failed: { mark: '✕', label: () => m.statusFailed },
  stalled: { mark: '✕', label: () => m.statusStalled },
  killed: { mark: '✕', label: () => m.statusKilled },
  asking: { mark: '?', label: () => m.stepAsking },
  running: { mark: '◐', label: () => m.statusRunning },
  todo: { mark: '○', label: () => m.phaseTodo },
  queued: { mark: '◐', label: () => m.stepQueued },
  merged: { mark: '●', label: () => m.stepMerged },
  conflict: { mark: '✕', label: () => m.kindConflict },
  verify_failed: { mark: '✕', label: () => m.kindVerifyFailed },
  push_rejected: { mark: '✕', label: () => m.stepPushRejected },
};

/** Ab so vielen Zeichen stehen die Zahl und das letzte (`5×◐`). */
const COUNTED_FROM = 5;

/** Das Zeichen eines Ausgangs; das eines laufenden Schritts dreht sich wie `StatusIcon`. */
export function OutcomeMark({ outcome }: { outcome: StepOutcome }) {
  const reduced = useReducedMotion();
  const { mark } = STEP_OUTCOMES[outcome];
  if (outcome !== 'running') return <>{mark}</>;
  // Der gedrehte Kasten der Glyphe (Breite mal Zeilenhöhe) ragte sonst bis zu 4 px über die Zeile
  // hinaus und vergrößerte ihren Überlauf; der feste Rahmen mit `overflow: clip` hält ihn, ohne
  // Tinte abzuschneiden oder die Grundlinie zu verschieben (in Chromium gemessen).
  return (
    <span className="inline-block overflow-clip">
      <span
        data-running-icon=""
        data-motion={reduced ? 'off' : 'on'}
        className={cn('inline-block', !reduced && SPIN)}
      >
        {mark}
      </span>
    </span>
  );
}

/**
 * Ein Zeichen je Durchgang, ab dem fünften die Zahl und das letzte. Laufen kann nur das letzte:
 * Der laufende Schritt ist der jüngste seiner Phase.
 */
function Marks({ marks }: { marks: readonly StepOutcome[] }) {
  const last = marks.at(-1);
  if (last === undefined) return null;
  const head =
    marks.length >= COUNTED_FROM
      ? `${marks.length}×`
      : marks
          .slice(0, -1)
          .map((o) => STEP_OUTCOMES[o].mark)
          .join('');
  return (
    <span data-marks="">
      {head}
      <OutcomeMark outcome={last} />
    </span>
  );
}

function PhaseIcon({ phase }: { phase: StepperPhase }) {
  if (phase.state === 'done') return <Check className="size-3.5 shrink-0" aria-hidden="true" />;
  if (phase.state === 'todo') {
    return <Circle className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />;
  }
  if (phase.status === undefined) {
    return <CircleDot className="size-3.5 shrink-0" aria-hidden="true" />;
  }
  return <StatusIcon status={phase.status} />;
}

function phaseText(phase: StepperPhase): string | undefined {
  if (phase.state === 'done') return m.phaseDone;
  if (phase.state === 'todo') return m.phaseTodo;
  return phase.status === undefined ? undefined : STATUSES[phase.status].label();
}

/**
 * Je Phase ihr Name und ein Zeichen je Durchgang; ohne Verlauf erledigte Phasen mit Haken, die
 * aktuelle mit dem Icon ihres Status, offene gedämpft. Wird es eng, kürzen die anderen Phasen mit
 * Auslassungszeichen, die aktuelle nie (ui.md §2.18).
 */
export function Stepper({ phases }: { phases: readonly StepperPhase[] }) {
  if (phases.length === 0) return null;
  return (
    <ol
      aria-label={m.stepper}
      className="flex min-w-0 items-center gap-1.5 overflow-hidden whitespace-nowrap"
    >
      {phases.map((phase) => {
        const text = phaseText(phase);
        return (
          <li
            key={phase.phase}
            data-phase={phase.phase}
            data-state={phase.state}
            className={cn(
              'inline-flex items-center gap-0.5',
              // Gekürzt wird mit Auslassungszeichen im Inneren, sonst verschwände ein `✕` stumm.
              phase.state === 'current' ? 'shrink-0 font-semibold' : 'min-w-0',
              phase.state === 'todo' && 'text-muted-foreground',
            )}
          >
            {phase.marks.length > 0 ? (
              <>
                {/* Der Satz nennt Phase und Ausgänge; sichtbar Name und Zeichen. */}
                <span aria-hidden="true" className="min-w-0 truncate">
                  <span>{phase.phase}</span> <Marks marks={phase.marks} />
                </span>
                <span className="sr-only">
                  {m.stepperMarks(
                    phase.phase,
                    phase.marks.map((o) => STEP_OUTCOMES[o].label()),
                  )}
                </span>
              </>
            ) : (
              <>
                <PhaseIcon phase={phase} />
                <span className="min-w-0 truncate">{phase.phase}</span>
                {text !== undefined && <span className="sr-only">{text}</span>}
              </>
            )}
          </li>
        );
      })}
    </ol>
  );
}

/** Ausgang eines erledigten Issues aus seinem State: Icon und Text, nie nur Farbe (ui.md §2.13). */
export function outcomeBadge(state: string): Badge {
  if (state === 'cancelled') return { icon: Ban, label: () => m.outcomeCancelled };
  if (state === 'rejected') return { icon: CircleX, label: () => m.outcomeRejected };
  return { icon: Check, label: () => m.statusDone };
}

/** `#2 · 10:02:07`; die volle Zeit steht im `title`. Leer, wenn weder Nummer noch Zeit da sind. */
export function settledStamp(seq?: number, at?: string): { text: string; title?: string } {
  const text = [
    seq === undefined ? undefined : `#${seq}`,
    at === undefined ? undefined : formatTime(at),
  ]
    .filter((part) => part !== undefined)
    .join(' · ');
  return at === undefined ? { text } : { text, title: formatDate(at) };
}
