/**
 * Ein Issue im Graphen des Tabs Loop (ui.md §2.18): ID, gekürzter Titel, Phasen-Stepper, Slot
 * bzw. Reviewer, Laufzeit der Phase, Runde und Marken, alles als Icon und Text. Ein Klick irgendwo
 * auf den Knoten filtert das Journal und öffnet die Details. Er liegt im Graph-Chunk, denn er
 * braucht die Andockpunkte von xyflow.
 */
import type { NodeProps } from '@xyflow/react';
import { useId } from 'react';
import { ageSince } from '../../app/loop-format.ts';
import type { LoopGraphNode, LoopNode } from '../../app/loop-model.ts';
import { type Clock, useNow } from '../../lib/use-now.ts';
import { cn } from '../../lib/utils.ts';
import { m } from '../../views/loop.messages.ts';
import type { FlowIssueNode } from '../deps/DepGraph.tsx';
import { Handles, POINTER, useReveal } from '../deps/DepNode.tsx';
import type { NodeSize } from '../deps/dep-layout.ts';
import { MarkList, outcomeBadge, Stepper, settledStamp, TONES } from './loop-badges.tsx';
import { FLASH_CLASS, useFlashOnChange } from './use-flash.ts';

/**
 * Größer als im Abschnitt Abhängigkeiten: Stepper, Slot, Laufzeit und Marken brauchen Zeilen, der
 * Stepper mit seinen Zeichen je Durchgang die Breite.
 */
export const LOOP_NODE_SIZE: NodeSize = { width: 320, height: 124 };

/** Daten jedes Knotens im Graphen, gleich welcher Art; jeder Renderer liest nur seine Art. */
export type LoopNodeData = {
  node: LoopGraphNode;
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

/** Eigene Komponente: Nur Knoten mit laufender Phase rendern im Takt der Uhr neu. */
function Runtime({ since, clock }: { since: string; clock: Clock }) {
  const now = useNow(clock);
  const age = ageSince(since, now);
  return age === undefined ? null : <span>{m.runtime(age)}</span>;
}

/**
 * Ausgang, Nummer und Zeit; Kontext-Voraussetzungen haben nur den Ausgang. Wird die Kopfzeile eng,
 * kürzt der Ausgang, Nummer und Zeit brechen nie um.
 */
function Settled({ settled }: { settled: NonNullable<LoopNode['settled']> }) {
  const { icon: Icon, label } = outcomeBadge(settled.state);
  const stamp = settledStamp(settled.seq, settled.at);
  return (
    <span className="inline-flex min-w-0 items-center gap-1 text-muted-foreground">
      <Icon className="size-3.5 shrink-0" aria-hidden="true" />
      <span className="min-w-0 truncate">{label()}</span>
      {stamp.text !== '' && (
        <span
          data-settled-stamp=""
          title={stamp.title}
          className="shrink-0 font-mono whitespace-nowrap"
        >
          {stamp.text}
        </span>
      )}
    </span>
  );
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
  const toneId = useId();
  if (node.kind !== 'issue') return null;
  const dim = node.faded ? 'text-muted-foreground' : undefined;
  const meta = [node.holder?.handle, node.phaseStartedAt, node.round].some((v) => v !== undefined);
  const tone = TONES[node.tone];
  // Platz in der Merge-Queue und Schritt des Merges zeigt im Graphen der Merge-Knoten
  // (ui.md §2.18); die Liste behält die Marken.
  const marks = node.marks.filter((x) => x.kind !== 'queued' && x.kind !== 'merging');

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
      {/* Der Knopf deckt mit `after:` den ganzen Knoten ab: Ein Klick irgendwo wählt ihn aus. Der
          Fokusring liegt innen, `overflow-hidden` schnitte einen äußeren ab; die Tonzeile beschreibt
          den Knopf, so hört sie auch, wer per Tab durch den Graphen geht. */}
      <button
        type="button"
        onClick={() => onSelect(node.id)}
        onFocus={reveal}
        aria-describedby={tone === undefined ? undefined : toneId}
        className="nopan flex min-w-0 flex-col items-stretch gap-0.5 rounded-sm text-left outline-none after:absolute after:inset-0 after:rounded-md focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset"
      >
        <span className="flex min-w-0 items-center gap-2 whitespace-nowrap">
          <span className={cn('shrink-0 font-mono', dim)}>{node.id}</span>
          {node.progress !== undefined && (
            <span className="shrink-0" title={m.progress(node.progress.done, node.progress.total)}>
              <span aria-hidden="true">
                {node.progress.done}/{node.progress.total}
              </span>
              <span className="sr-only">{m.progress(node.progress.done, node.progress.total)}</span>
            </span>
          )}
          {node.settled !== undefined && <Settled settled={node.settled} />}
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
          id={toneId}
          data-tone-label=""
          className="inline-flex min-w-0 items-center gap-1 truncate font-medium text-(--tone)"
        >
          <tone.icon className="size-3.5 shrink-0" aria-hidden="true" />
          {node.pass === undefined
            ? tone.label(node)
            : `${tone.label(node)} · ${m.phasePass(node.pass.phase, node.pass.n)}`}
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
      <MarkList marks={marks} className="min-w-0 overflow-hidden" />
    </div>
  );
}
