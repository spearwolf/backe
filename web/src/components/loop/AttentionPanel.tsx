import type { AttentionKind } from '@backe/loop/read-model-types.ts';
import {
  CirclePause,
  GitMerge,
  Hourglass,
  type LucideIcon,
  MessageCircleQuestion,
  TriangleAlert,
} from 'lucide-react';
import type { LoopStore } from '../../data/loop-store.ts';
import { useSignal } from '../../data/use-signal.ts';
import { m } from '../../views/loop.messages.ts';
import { IssueLink } from './IssueLink.tsx';

const KINDS: Record<AttentionKind, { icon: LucideIcon; label: () => string }> = {
  escalated: { icon: TriangleAlert, label: () => m.attentionEscalated },
  stalled: { icon: Hourglass, label: () => m.attentionStalled },
  decision: { icon: MessageCircleQuestion, label: () => m.attentionDecision },
  merge_approval: { icon: GitMerge, label: () => m.attentionMergeApproval },
  on_hold: { icon: CirclePause, label: () => m.attentionOnHold },
};

/** Was den Menschen braucht, mit Grund und Link auf den Issue-Tab (ui.md §2.18). Icon und Text, nie nur Farbe. */
export function AttentionPanel({ backlog, loop }: { backlog: string; loop: LoopStore }) {
  const items = useSignal(loop.attention);
  return (
    <section aria-labelledby="loop-attention" className="rounded-md border">
      <h2 id="loop-attention" className="border-b px-2 py-1.5 text-sm font-semibold">
        {m.attention}
      </h2>
      {items.length === 0 ? (
        <p className="px-2 py-1.5 text-sm text-muted-foreground">{m.nothingNeeded}</p>
      ) : (
        <ul>
          {items.map((a) => {
            const { icon: Icon, label } = KINDS[a.kind];
            return (
              <li key={`${a.issue}:${a.kind}`} className="border-b px-2 py-1.5 text-sm">
                <div className="flex flex-wrap items-center gap-x-2">
                  <Icon className="size-4 shrink-0" aria-hidden="true" />
                  <span className="font-medium">{label()}</span>
                  <IssueLink backlog={backlog} id={a.issue} />
                </div>
                <p className="text-xs text-muted-foreground">{a.reason}</p>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
