import { useState } from 'react';
import { AttentionPanel } from '../components/loop/AttentionPanel.tsx';
import { JournalPanel } from '../components/loop/JournalPanel.tsx';
import { QueuesPanel } from '../components/loop/QueuesPanel.tsx';
import { SlotsPanel } from '../components/loop/SlotsPanel.tsx';
import { StatusLine } from '../components/loop/StatusLine.tsx';
import type { LoopStore } from '../data/loop-store.ts';
import { type Clock, systemClock, useNow } from '../lib/use-now.ts';
import { m } from './loop.messages.ts';

type Props = {
  backlog: string;
  loop: LoopStore;
  /** Die Uhr der Zeitangaben; Tests geben eine feste mit. */
  clock?: Clock;
};

/**
 * Tab Loop (ui.md §2.18), als eigener Chunk geladen: Statuszeile, Seitenleiste (Slots,
 * Merge-Queues, Braucht dich) und Journal. Die Hauptfläche links neben dem Journal ist für Graph
 * und Liste frei.
 */
export default function LoopView({ backlog, loop, clock = systemClock }: Props) {
  const now = useNow(clock);
  const [issue, setIssue] = useState<string | undefined>(undefined);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <h1 className="sr-only">{m.title}</h1>
      <div className="grid min-h-0 flex-1 content-start gap-4 overflow-auto p-4 lg:grid-cols-[20rem_minmax(0,1fr)]">
        <aside className="space-y-4">
          <SlotsPanel backlog={backlog} loop={loop} now={now} />
          <QueuesPanel backlog={backlog} loop={loop} now={now} />
          <AttentionPanel backlog={backlog} loop={loop} />
        </aside>
        <div className="flex min-w-0 flex-col gap-4">
          {/* Hauptfläche: hier kommen Graph und Liste hin. */}
          <div data-loop-main className="min-h-0 flex-1" />
          <JournalPanel backlog={backlog} loop={loop} issue={issue} onIssue={setIssue} />
        </div>
      </div>
      <StatusLine loop={loop} now={now} />
    </div>
  );
}
