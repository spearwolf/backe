import { CirclePause, Pause, Play } from 'lucide-react';
import { ageSince, shortSha } from '../../app/loop-format.ts';
import { mergeStepLabel } from '../../app/loop-model.ts';
import type { LoopStore } from '../../data/loop-store.ts';
import { useSignal } from '../../data/use-signal.ts';
import { useWrites } from '../../data/write-context.tsx';
import { cn } from '../../lib/utils.ts';
import { m } from '../../views/loop.messages.ts';
import { Button } from '../ui/button.tsx';
import { ActionError } from '../write/ActionError.tsx';
import { useAction } from '../write/use-action.ts';
import { IssueLink } from './IssueLink.tsx';
import { ResumeButton } from './ResumeButton.tsx';
import { FLASH_CLASS, useFlash } from './use-flash.ts';

type Props = { backlog: string; loop: LoopStore; now: number };

function QueueItem({
  backlog,
  loop,
  queueKey,
  now,
}: {
  backlog: string;
  loop: LoopStore;
  queueKey: string;
  now: number;
}) {
  const queue = useSignal(loop.queues.get(queueKey));
  const flash = useFlash(useSignal(loop.changedAt(`queue:${queueKey}`)));
  const paused = useSignal(loop.paused);
  const { canWrite, writes } = useWrites();
  const pause = useAction();
  if (queue === undefined) return null;
  const { running, pending, last_merge: last } = queue;
  const step = running === undefined ? undefined : mergeStepLabel(running.step);
  const base = shortSha(running?.base_sha);
  const verify = ageSince(running?.verify_started_at, now);
  const lastAge = ageSince(last?.updated_at, now);
  return (
    <li
      data-live={flash ? 'fresh' : undefined}
      className={cn(
        'border-b border-l-2 border-l-transparent px-2 py-1.5 text-sm transition-colors duration-300',
        flash && FLASH_CLASS,
      )}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="font-medium">
          {queue.repo} → {queue.target}
        </span>
        {queue.paused && (
          <span className="inline-flex items-center gap-1 text-xs font-medium">
            <CirclePause className="size-3.5" aria-hidden="true" />
            {m.queuePaused}
          </span>
        )}
        {canWrite && !queue.paused && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={pause.busy}
            onClick={() => void pause.run(() => writes.run('loop_pause', { repo: queue.repo }))}
          >
            <Pause aria-hidden="true" />
            {m.pauseRepo(queue.repo)}
          </Button>
        )}
        {canWrite && paused?.repos.includes(queue.repo) === true && (
          <ResumeButton repo={queue.repo} />
        )}
      </div>
      {queue.paused_reason !== undefined && (
        <p className="mt-1 text-xs text-muted-foreground">
          {m.pausedVerifyBase(queue.paused_reason.target, queue.paused_reason.sha.slice(0, 7))}{' '}
          <code className="break-all">{queue.paused_reason.log}</code>
        </p>
      )}
      <ActionError error={pause.error} />
      {running === undefined ? (
        <p className="text-xs text-muted-foreground">{m.idle}</p>
      ) : (
        <p className="flex flex-wrap items-center gap-x-2 text-xs">
          <Play className="size-3.5" aria-hidden="true" />
          <IssueLink backlog={backlog} id={running.issue} />
          {step !== undefined && <span className="font-mono">{step}</span>}
          <span className="text-muted-foreground">{m.kind(running.kind)}</span>
          {base !== undefined && (
            <span className="font-mono text-muted-foreground">{m.base(base)}</span>
          )}
          {verify !== undefined && (
            <span className="text-muted-foreground">{m.verifyFor(verify)}</span>
          )}
        </p>
      )}
      {pending.length > 0 && (
        <ol className="mt-0.5 space-y-0.5 text-xs text-muted-foreground">
          {pending.map((job) => (
            <li key={job.id} className="flex items-center gap-x-2">
              <IssueLink backlog={backlog} id={job.issue} />
              <span>{m.kind(job.kind)}</span>
              <span>{m.waiting}</span>
            </li>
          ))}
        </ol>
      )}
      {last !== undefined && lastAge !== undefined && (
        <p className="mt-0.5 text-xs text-muted-foreground">{m.lastMerge(last.issue, lastAge)}</p>
      )}
    </li>
  );
}

/** Merge-Queues je Repo und Ziel-Branch (ui.md §2.18, Seitenleiste). */
export function QueuesPanel({ backlog, loop, now }: Props) {
  const keys = useSignal(loop.queues.keys);
  return (
    <section aria-labelledby="loop-queues" className="rounded-md border">
      <h2 id="loop-queues" className="border-b px-2 py-1.5 text-sm font-semibold">
        {m.queues}
      </h2>
      {keys.length === 0 ? (
        <p className="px-2 py-1.5 text-sm text-muted-foreground">{m.noQueues}</p>
      ) : (
        <ul>
          {keys.map((key) => (
            <QueueItem key={key} backlog={backlog} loop={loop} queueKey={key} now={now} />
          ))}
        </ul>
      )}
    </section>
  );
}
