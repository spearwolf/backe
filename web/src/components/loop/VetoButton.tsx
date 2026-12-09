import { useWrites } from '../../data/write-context.tsx';
import { m } from '../../views/loop.messages.ts';
import { Button } from '../ui/button.tsx';
import { ActionError } from '../write/ActionError.tsx';
import { useAction } from '../write/use-action.ts';

/**
 * Das Veto gegen eine Antwort der Triage: Es öffnet die Frage wieder (`issue_reopen`); buchen tut
 * es die Backstube im nächsten Tick (backstube.md §2.10.3, rueckfragen.md §2.11.5). Ohne
 * Schreibrecht steht es nicht da.
 */
export function VetoButton({ id }: { id: string }) {
  const { canWrite, writes } = useWrites();
  const { busy, error, run } = useAction();
  if (!canWrite) return null;
  return (
    <span className="ml-auto">
      <Button
        type="button"
        size="xs"
        variant="outline"
        aria-label={m.vetoOf(id)}
        data-focus-return
        disabled={busy}
        onClick={() => void run(() => writes.run('issue_reopen', { id }))}
      >
        {m.veto}
      </Button>
      <ActionError error={error} />
    </span>
  );
}
