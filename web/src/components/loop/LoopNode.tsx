/**
 * Ein Knoten im Graphen des Tabs Loop (ui.md §2.18): ID, gekürzter Titel, Phasen-Stepper, Slot
 * bzw. Reviewer, Laufzeit der Phase, Runde und Marken, alles als Icon und Text. Ein Klick irgendwo
 * auf den Knoten filtert das Journal und öffnet die Details. Er liegt im Graph-Chunk, denn er
 * braucht die Andockpunkte von xyflow.
 */
import type { NodeProps } from '@xyflow/react';
import { Check, Circle, CircleDot } from 'lucide-react';
import { ageSince } from '../../app/loop-format.ts';
import type { LoopNode, StepperPhase } from '../../app/loop-model.ts';
import { type Clock, useNow } from '../../lib/use-now.ts';
import { cn } from '../../lib/utils.ts';
import { m } from '../../views/loop.messages.ts';
import type { FlowIssueNode } from '../deps/DepGraph.tsx';
import { Handles, POINTER, useReveal } from '../deps/DepNode.tsx';
import type { NodeSize } from '../deps/dep-layout.ts';
import { MarkList, STATUSES, StatusIcon, TONES } from './loop-badges.tsx';
import { FLASH_CLASS, useFlashOnChange } from './use-flash.ts';

/** Größer als im Abschnitt Abhängigkeiten: Stepper, Slot, Laufzeit und Marken brauchen Zeilen. */
export const LOOP_NODE_SIZE: NodeSize = { width: 288, height: 124 };

export type LoopNodeData = {
  node: LoopNode;
  /** `node` als JSON: Vergleich mit der letzten Runde und Auslöser der Hervorhebung. */
  sig: string;
  selected: boolean;
  /** Stabil (etwa per `useCallback`), sonst baut der Graph alle Knotenobjekte neu. */
  onSelect: (id: string) => void;
  clock: Clock;
};

export function sameLoopNode(a: LoopNodeData, b: LoopNodeData): boolean {
  return (
    a.sig === b.sig && a.selected === b.selected && a.onSelect === b.onSelect && a.clock === b.clock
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

/** Erledigte Phasen mit Haken, die aktuelle mit dem Icon ihres Status, offene gedämpft. */
function Stepper({ phases }: { phases: readonly StepperPhase[] }) {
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
              phase.state === 'current' && 'font-semibold',
              phase.state === 'todo' && 'text-muted-foreground',
            )}
          >
            <PhaseIcon phase={phase} />
            {phase.phase}
            {text !== undefined && <span className="sr-only">{text}</span>}
          </li>
        );
      })}
    </ol>
  );
}

/** Eigene Komponente: Nur Knoten mit laufender Phase rendern im Takt der Uhr neu. */
function Runtime({ since, clock }: { since: string; clock: Clock }) {
  const now = useNow(clock);
  const age = ageSince(since, now);
  return age === undefined ? null : <span>{m.runtime(age)}</span>;
}

export function LoopIssueNode(props: NodeProps<FlowIssueNode<LoopNodeData>>) {
  const { data, positionAbsoluteX, positionAbsoluteY } = props;
  const { node, sig, selected, onSelect, clock } = data;
  const reveal = useReveal(
    positionAbsoluteX,
    positionAbsoluteY,
    props.width ?? LOOP_NODE_SIZE.width,
    props.height ?? LOOP_NODE_SIZE.height,
  );
  const flash = useFlashOnChange(sig);
  const dim = node.faded ? 'text-muted-foreground' : undefined;
  const meta = [node.holder?.handle, node.phaseStartedAt, node.round].some((v) => v !== undefined);
  const tone = TONES[node.tone];

  return (
    <div
      data-loop-node={node.id}
      data-faded={node.faded ? 'true' : undefined}
      data-tone={node.tone}
      data-live={flash ? 'fresh' : undefined}
      aria-current={selected ? 'true' : undefined}
      style={POINTER}
      className={cn(
        'relative flex h-full w-full flex-col gap-0.5 overflow-hidden rounded-md border border-l-4 bg-card px-2 py-1.5 text-xs text-card-foreground transition-colors duration-300',
        // Farbe zusätzlich zu Icon und Text, nie statt ihrer (ui.md §2.13).
        tone?.color,
        // Erledigt: gestrichelt und gedämpft wie im Abschnitt Abhängigkeiten (ui.md §2.9.5).
        node.faded && 'border-dashed',
        // Auswahl als Ring in Vordergrundfarbe, nicht als Fläche wie die Hervorhebung einer
        // Änderung; `ring-ring` ist dem Fokus vorbehalten.
        selected && 'ring-2 ring-foreground',
        flash && FLASH_CLASS,
      )}
    >
      <Handles />
      {/* Der Knopf deckt mit `after:` den ganzen Knoten ab: Ein Klick irgendwo wählt ihn aus. */}
      <button
        type="button"
        onClick={() => onSelect(node.id)}
        onFocus={reveal}
        className="nopan flex min-w-0 flex-col items-stretch gap-0.5 rounded-sm text-left outline-none after:absolute after:inset-0 after:rounded-md focus-visible:after:ring-2 focus-visible:after:ring-ring"
      >
        <span className="flex min-w-0 items-center gap-2">
          <span className={cn('font-mono', dim)}>{node.id}</span>
          {node.progress !== undefined && (
            <span title={m.progress(node.progress.done, node.progress.total)}>
              <span aria-hidden="true">
                {node.progress.done}/{node.progress.total}
              </span>
              <span className="sr-only">{m.progress(node.progress.done, node.progress.total)}</span>
            </span>
          )}
          {node.faded && (
            <span className="inline-flex items-center gap-0.5 text-muted-foreground">
              <Check className="size-3.5 shrink-0" aria-hidden="true" />
              {m.settled}
            </span>
          )}
        </span>
        {node.title === undefined ? (
          <span className="text-sm italic text-muted-foreground">{m.missing}</span>
        ) : (
          <span className={cn('min-w-0 truncate text-sm', dim)} title={node.title}>
            {node.title}
          </span>
        )}
      </button>
      {tone !== undefined && (
        <span
          data-tone-label=""
          className="inline-flex min-w-0 items-center gap-1 truncate font-medium text-(--tone)"
        >
          <tone.icon className="size-3.5 shrink-0" aria-hidden="true" />
          {tone.label(node.waitsOn ?? [])}
        </span>
      )}
      <Stepper phases={node.stepper} />
      {meta && (
        <div className="flex min-w-0 items-center gap-x-2 overflow-hidden whitespace-nowrap text-muted-foreground">
          {node.holder !== undefined && <span className="font-mono">{node.holder.handle}</span>}
          {node.phaseStartedAt !== undefined && (
            <Runtime since={node.phaseStartedAt} clock={clock} />
          )}
          {node.round !== undefined && <span className="font-mono">{node.round}</span>}
        </div>
      )}
      <MarkList marks={node.marks} className="min-w-0 overflow-hidden" />
    </div>
  );
}
