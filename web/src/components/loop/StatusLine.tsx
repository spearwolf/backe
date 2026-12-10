import { CirclePause, CirclePlay, CircleStop, Pause } from 'lucide-react';
import { ageSince, shortShift } from '../../app/loop-format.ts';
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
 * Statuszeile des Tabs Loop (ui.md §2.18): läuft die Instanz, Zeit seit dem letzten Tick, die
 * gekürzte UUID der offenen Schicht, Pause für alles oder einzelne Repos, bei der Bremse für
 * Harness-Fehler mit Grund, dazu die Knöpfe. Pause wirkt sofort und ohne Rückfrage; Weiter steht
 * da, sobald irgendetwas pausiert ist, und hebt alles auf. Ohne Schreibrecht gibt es keine Knöpfe.
 */
export function StatusLine({ loop, now }: Props) {
  const instance = useSignal(loop.instance);
  const paused = useSignal(loop.paused);
  const shift = useSignal(loop.shift);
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
      {shift !== undefined && shift.ended_at === undefined && (
        <span className="text-muted-foreground">
          {m.shift} <span className="font-mono">{shortShift(shift.id)}</span>
        </span>
      )}
      {all && (
        <span className="inline-flex items-center gap-1 font-medium">
          <CirclePause className="size-4" aria-hidden="true" />
          {m.pausedAll}
        </span>
      )}
      {paused?.harness !== undefined && (
        <span className="text-muted-foreground">
          {m.pausedHarness(paused.harness.harness, paused.harness.runs.length)}
        </span>
      )}
      {!all && repos.length > 0 && (
        <span className="inline-flex items-center gap-1 font-medium">
          <CirclePause className="size-4" aria-hidden="true" />
          {m.pausedRepos(repos.join(', '))}
        </span>
      )}
      {canWrite && !all && (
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
      )}
      {/* Weiter ohne Repo hebt jede Pause auf, auch die eines Repos ohne eigene Queue. */}
      {canWrite && (all || repos.length > 0) && <ResumeButton />}
      <ActionError error={pause.error} />
    </section>
  );
}
