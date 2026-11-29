import type { JournalEvent, StepStatus } from '@backe/loop/read-model-types.ts';
import { Check, CircleDot, type LucideIcon, SkipForward, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { LoopStore } from '../../data/loop-store.ts';
import { useSignal } from '../../data/use-signal.ts';
import { formatTime } from '../../lib/format.ts';
import { cn } from '../../lib/utils.ts';
import { m } from '../../views/loop.messages.ts';
import { Button } from '../ui/button.tsx';
import { IssueLink } from './IssueLink.tsx';
import { FLASH_CLASS, useFlash } from './use-flash.ts';

type Props = {
  backlog: string;
  loop: LoopStore;
  /** Filter auf ein Issue; `undefined` zeigt alle. */
  issue: string | undefined;
  onIssue: (issue: string | undefined) => void;
};

const RESULTS: Record<StepStatus, { icon: LucideIcon; label: () => string }> = {
  started: { icon: CircleDot, label: () => m.resultStarted },
  succeeded: { icon: Check, label: () => m.resultSucceeded },
  failed: { icon: X, label: () => m.resultFailed },
  skipped: { icon: SkipForward, label: () => m.resultSkipped },
};

/**
 * Die Phase eines Eintrags. Der Executor legt die ganze Aktion als Nutzlast ab: `start_phase` und
 * `restart` tragen sie im Plan (`plan.phase.name`), das Ergebnis von `start_phase` nennt nur den
 * Lauf (`{run, handle}`). Sonst gilt der Lauf des Eintrags.
 */
function phaseOf(entry: JournalEvent, loop: LoopStore): string {
  const payload = entry.payload;
  let run = entry.run;
  if (typeof payload === 'object' && payload !== null) {
    const p = payload as { plan?: { phase?: { name?: unknown } }; run?: unknown };
    const name = p.plan?.phase?.name;
    if (typeof name === 'string') return name;
    if (typeof p.run === 'string') run = p.run;
  }
  return run === null ? '' : (loop.runs.server(run)?.phase ?? '');
}

function Row({
  backlog,
  loop,
  entry,
  onMount,
}: {
  backlog: string;
  loop: LoopStore;
  entry: JournalEvent;
  onMount: boolean;
}) {
  // Jeden Render neu: Das Signal entsteht nach einem Neustart des Journals neu.
  const flash = useFlash(useSignal(loop.changedAt(`journal:${entry.id}`)), onMount);
  const { icon: Icon, label } = RESULTS[entry.status];
  return (
    <tr
      data-live={flash ? 'fresh' : undefined}
      className={cn(
        'border-b border-l-2 border-l-transparent transition-colors duration-300',
        flash && FLASH_CLASS,
      )}
    >
      <td className="px-2 py-1 font-mono text-xs whitespace-nowrap">
        <time dateTime={entry.created_at}>{formatTime(entry.created_at)}</time>
      </td>
      <td className="px-2 py-1">{entry.action}</td>
      <td className="px-2 py-1">
        {entry.issue !== null && <IssueLink backlog={backlog} id={entry.issue} />}
      </td>
      <td className="px-2 py-1">{phaseOf(entry, loop)}</td>
      <td className="px-2 py-1 text-muted-foreground">{entry.rule}</td>
      <td className="px-2 py-1">
        <span className="inline-flex items-center gap-1">
          <Icon className="size-3.5 shrink-0" aria-hidden="true" />
          {label()}
        </span>
      </td>
    </tr>
  );
}

/**
 * Journal der Backstube (ui.md §2.18): neueste oben, auf ein Issue filterbar, ältere über »Mehr«.
 * Der Server schickt nur neue Einträge (ui.md §2.4.1 Punkt 6); die erste Seite des Filters lädt
 * das Panel selbst, beim Öffnen, beim Wechsel des Filters und nach einem Neubeginn des Journals.
 */
export function JournalPanel({ backlog, loop, issue, onIssue }: Props) {
  const journal = useSignal(loop.journal);
  const rows = useSignal(loop.rows(issue));
  const more = useSignal(loop.hasMore(issue));
  const loading = useSignal(loop.loading);
  const generation = useSignal(loop.generation);
  // Zeilen, die schon beim Öffnen des Tabs da waren, heben sich nicht hervor.
  const [initial] = useState(() => new Set(journal.map((e) => e.id)));
  useEffect(() => {
    // `generation` nur als Anlass: Nach einem Neubeginn fehlt dem Filter seine erste Seite.
    void generation;
    loop.ensure(issue).catch(() => {});
  }, [loop, issue, generation]);
  const issues = [
    ...new Set([
      ...journal.flatMap((e) => (e.issue === null ? [] : [e.issue])),
      ...(issue === undefined ? [] : [issue]),
    ]),
  ].sort();
  return (
    <section aria-labelledby="loop-journal" className="min-w-0 rounded-md border">
      <div className="flex items-center justify-between gap-2 border-b px-2 py-1.5">
        <h2 id="loop-journal" className="text-sm font-semibold">
          {m.journal}
        </h2>
        <select
          aria-label={m.journalFilter}
          value={issue ?? ''}
          onChange={(e) => onIssue(e.target.value === '' ? undefined : e.target.value)}
          className="h-7 rounded-md border bg-background px-2 text-xs outline-none focus-visible:ring-[3px] focus-visible:ring-ring"
        >
          <option value="">{m.allIssues}</option>
          {issues.map((id) => (
            <option key={id} value={id}>
              {id}
            </option>
          ))}
        </select>
      </div>
      {rows.length === 0 ? (
        <p className="px-2 py-1.5 text-sm text-muted-foreground">{m.noJournal}</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="text-xs text-muted-foreground">
              <tr className="border-b">
                <th scope="col" className="px-2 py-1 font-medium">
                  {m.colTime}
                </th>
                <th scope="col" className="px-2 py-1 font-medium">
                  {m.colAction}
                </th>
                <th scope="col" className="px-2 py-1 font-medium">
                  {m.colIssue}
                </th>
                <th scope="col" className="px-2 py-1 font-medium">
                  {m.colPhase}
                </th>
                <th scope="col" className="px-2 py-1 font-medium">
                  {m.colRule}
                </th>
                <th scope="col" className="px-2 py-1 font-medium">
                  {m.colResult}
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((entry) => (
                <Row
                  key={entry.id}
                  backlog={backlog}
                  loop={loop}
                  entry={entry}
                  onMount={!initial.has(entry.id)}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}
      {more && (
        <div className="p-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={loading}
            onClick={() => void loop.loadMore(issue).catch(() => {})}
          >
            {m.more}
          </Button>
        </div>
      )}
    </section>
  );
}
