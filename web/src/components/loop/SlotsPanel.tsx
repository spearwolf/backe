import { ageSince, isWebUrl } from '../../app/loop-format.ts';
import type { LoopStore } from '../../data/loop-store.ts';
import { useStore } from '../../data/store-context.tsx';
import { useSignal } from '../../data/use-signal.ts';
import { cn } from '../../lib/utils.ts';
import { m } from '../../views/loop.messages.ts';
import { IssueLink } from './IssueLink.tsx';
import { FLASH_CLASS, useFlash } from './use-flash.ts';

type Props = { backlog: string; loop: LoopStore; now: number };

const ROLES = {
  slot: () => m.roleSlot,
  reviewer: () => m.roleReviewer,
  triage: () => m.roleTriage,
};

/** Session des gehaltenen Issues (`backstube.session`): ein Link, wenn sie eine URL ist, sonst der Name. */
export function SessionRef({ value }: { value: string }) {
  return (
    <span>
      {m.session}:{' '}
      {isWebUrl(value) ? (
        <a href={value} target="_blank" rel="noreferrer noopener" className="underline">
          {value}
        </a>
      ) : (
        <span className="font-mono text-xs">{value}</span>
      )}
    </span>
  );
}

function SlotItem({
  backlog,
  loop,
  handle,
  now,
}: {
  backlog: string;
  loop: LoopStore;
  handle: string;
  now: number;
}) {
  const store = useStore();
  const slot = useSignal(loop.slots.get(handle));
  const run = useSignal(loop.runs.get(slot?.run ?? ''));
  const issue = useSignal(store.issues.get(slot?.issue ?? ''));
  const flash = useFlash(useSignal(loop.changedAt(`slot:${handle}`)));
  if (slot === undefined) return null;
  const session = issue?.props?.['backstube.session'];
  const runtime = ageSince(run?.started_at, now);
  const beat = ageSince(run?.heartbeat_at, now);
  return (
    <li
      data-live={flash ? 'fresh' : undefined}
      className={cn(
        'border-b border-l-2 border-l-transparent px-2 py-1.5 text-sm transition-colors duration-300',
        flash && FLASH_CLASS,
      )}
    >
      <div className="flex flex-wrap items-baseline gap-x-2">
        <span className="font-mono text-xs">{slot.handle}</span>
        <span className="text-xs text-muted-foreground">{ROLES[slot.role]()}</span>
        {slot.issue === undefined ? (
          <span className="text-muted-foreground">{m.free}</span>
        ) : (
          <IssueLink backlog={backlog} id={slot.issue} />
        )}
      </div>
      {slot.issue !== undefined && (
        <div className="space-y-0.5 text-xs text-muted-foreground">
          {issue !== undefined && <div className="truncate">{issue.title}</div>}
          <div>
            {slot.phase !== undefined && (
              <span>
                {m.phase}: {slot.phase}
              </span>
            )}
            {run?.harness != null && (
              <span>
                {' · '}
                {m.harness}: {run.harness}
              </span>
            )}
          </div>
          <div>
            {runtime !== undefined && <span>{m.runtime(runtime)}</span>}
            {beat !== undefined && (
              <span>
                {' · '}
                {m.heartbeat(beat)}
              </span>
            )}
          </div>
          {typeof session === 'string' && session !== '' && <SessionRef value={session} />}
        </div>
      )}
    </li>
  );
}

/** Slots, Reviewer und Triage mit dem gehaltenen Issue (ui.md §2.18, Seitenleiste); ein freier Slot heißt »frei«. */
export function SlotsPanel({ backlog, loop, now }: Props) {
  const handles = useSignal(loop.slots.keys);
  return (
    <section aria-labelledby="loop-slots" className="rounded-md border">
      <h2 id="loop-slots" className="border-b px-2 py-1.5 text-sm font-semibold">
        {m.slots}
      </h2>
      {handles.length === 0 ? (
        <p className="px-2 py-1.5 text-sm text-muted-foreground">{m.noSlots}</p>
      ) : (
        <ul>
          {handles.map((h) => (
            <SlotItem key={h} backlog={backlog} loop={loop} handle={h} now={now} />
          ))}
        </ul>
      )}
    </section>
  );
}
