import { CirclePause, CirclePlay, CircleStop, Pause } from 'lucide-react';
import { ageSince } from '../../app/loop-format.ts';
import type { LoopStore } from '../../data/loop-store.ts';
import { useSignal } from '../../data/use-signal.ts';
import { useWrites } from '../../data/write-context.tsx';
import { m } from '../../views/loop.messages.ts';
import { Button } from '../ui/button.tsx';
import { ActionError } from '../write/ActionError.tsx';
import { useAction } from '../write/use-action.ts';
import { ResumeButton } from './ResumeButton.tsx';

type Props = { loop: LoopStore; now: number };

/**
 * Statuszeile des Tabs Loop (ui.md §2.18): läuft die Instanz, Zeit seit dem letzten Tick, Pause
 * für alles oder einzelne Repos, dazu der Knopf. Pause wirkt sofort und ohne Rückfrage; ohne
 * Schreibrecht gibt es keine Knöpfe.
 */
export function StatusLine({ loop, now }: Props) {
  const instance = useSignal(loop.instance);
  const paused = useSignal(loop.paused);
  const { canWrite, writes } = useWrites();
  const pause = useAction();
  const running = instance?.running === true;
  const tick = ageSince(instance?.last_tick, now);
  const repos = paused?.repos ?? [];
  const all = paused?.all === true;
  return (
    <section
      aria-label={m.statusLine}
      className="flex flex-wrap items-center gap-3 border-t px-4 py-2 text-sm"
    >
      <span className="inline-flex items-center gap-1.5 font-medium">
        {running ? (
          <CirclePlay className="size-4" aria-hidden="true" />
        ) : (
          <CircleStop className="size-4" aria-hidden="true" />
        )}
        {running ? m.running : m.stopped}
      </span>
      <span className="text-muted-foreground">
        {tick === undefined ? m.noTick : m.lastTick(tick)}
      </span>
      {all && (
        <span className="inline-flex items-center gap-1 font-medium">
          <CirclePause className="size-4" aria-hidden="true" />
          {m.pausedAll}
        </span>
      )}
      {!all && repos.length > 0 && (
        <span className="inline-flex items-center gap-1 font-medium">
          <CirclePause className="size-4" aria-hidden="true" />
          {m.pausedRepos(repos.join(', '))}
        </span>
      )}
      {canWrite &&
        (all ? (
          <ResumeButton />
        ) : (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={pause.busy}
            onClick={() => void pause.run(() => writes.run('loop_pause', {}))}
          >
            <Pause aria-hidden="true" />
            {m.pause}
          </Button>
        ))}
      <ActionError error={pause.error} />
    </section>
  );
}
