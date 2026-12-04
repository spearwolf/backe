import type { LoopState } from '@backe/loop/read-model-types.ts';
import type { LoopStore } from '../../data/loop-store.ts';
import { useStore } from '../../data/store-context.tsx';
import { useSignal } from '../../data/use-signal.ts';
import { m } from '../../views/loop.messages.ts';
import { IssueLink } from './IssueLink.tsx';
import { ATTENTION_KINDS } from './loop-badges.tsx';

type Entry = LoopState['attention'][number];

/**
 * Was den Menschen braucht (ui.md §2.18). Wartet ein Issue auf eine Entscheidung, steht die
 * Entscheidung vorn, denn sie ist zu beantworten; das wartende Issue folgt nach »für«. Je
 * Entscheidung eine Zeile, auch wenn mehrere Issues auf sie warten. Icon, Text und Farbe.
 * Eine hängende Phase fehlt: Die Backstube startet sie selbst neu oder eskaliert sie.
 */
export function AttentionPanel({ backlog, loop }: { backlog: string; loop: LoopStore }) {
  const items = useSignal(loop.attention).filter((a) => a.kind !== 'stalled');
  const seen = new Set<string>();
  const rows = [
    ...items.filter((a) => a.decision !== undefined),
    ...items.filter((a) => a.decision === undefined),
  ].filter((a) => {
    const key = a.decision ?? `${a.issue}:${a.kind}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return (
    <section aria-labelledby="loop-attention" className="rounded-md border">
      <h2 id="loop-attention" className="border-b px-2 py-1.5 text-sm font-semibold">
        {m.attention}
      </h2>
      {rows.length === 0 ? (
        <p className="px-2 py-1.5 text-sm text-muted-foreground">{m.nothingNeeded}</p>
      ) : (
        <ul>
          {rows.map((a) => (
            <Row key={a.decision ?? `${a.issue}:${a.kind}`} backlog={backlog} entry={a} />
          ))}
        </ul>
      )}
    </section>
  );
}

function Row({ backlog, entry }: { backlog: string; entry: Entry }) {
  const { icon: Icon, label } = ATTENTION_KINDS[entry.kind];
  const target = entry.decision ?? entry.issue;
  return (
    <li className="border-b border-l-4 border-l-attention px-2 py-1.5 text-sm">
      <div className="flex flex-wrap items-center gap-x-2">
        <Icon className="size-4 shrink-0 text-attention" aria-hidden="true" />
        <span className="font-medium">{label()}</span>
        <IssueLink backlog={backlog} id={target} />
      </div>
      <Title id={target} className="text-sm" />
      {entry.commands !== undefined && (
        <p className="font-mono text-xs text-muted-foreground">
          {m.allowlistRejects(entry.commands.join(', '))}
        </p>
      )}
      {entry.decision !== undefined && (
        <p className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
          <span>{m.attentionFor}</span>
          <IssueLink backlog={backlog} id={entry.issue} />
          <Title id={entry.issue} />
        </p>
      )}
    </li>
  );
}

function Title({ id, className }: { id: string; className?: string }) {
  const issue = useSignal(useStore().issues.get(id));
  if (issue === undefined) return null;
  return (
    <span className={`block min-w-0 truncate ${className ?? ''}`} title={issue.title}>
      {issue.title}
    </span>
  );
}
