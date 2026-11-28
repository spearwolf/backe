import { Play } from 'lucide-react';
import { useState } from 'react';
import { useWrites } from '../../data/write-context.tsx';
import { m } from '../../views/loop.messages.ts';
import { Button } from '../ui/button.tsx';
import { ConfirmDialog } from '../write/ConfirmDialog.tsx';
import { useAction } from '../write/use-action.ts';

/**
 * Weiter fragt nach (ui.md §2.18, Notbremse): ein Dialog, dann `loop_resume`, für ein Repo oder
 * ohne `repo` für alles. Den neuen Zustand liefert das Ereignis `loop`, nicht die Antwort.
 */
export function ResumeButton({ repo }: { repo?: string }) {
  const { writes } = useWrites();
  const [open, setOpen] = useState(false);
  const action = useAction();
  const confirm = (): void => {
    void action
      .run(() => writes.run('loop_resume', repo === undefined ? {} : { repo }))
      .then((ok) => {
        if (ok) setOpen(false);
      });
  };
  const change = (next: boolean): void => {
    setOpen(next);
    if (!next) action.reset();
  };
  return (
    <>
      <Button type="button" variant="outline" size="sm" onClick={() => change(true)}>
        <Play aria-hidden="true" />
        {repo === undefined ? m.resume : m.resumeRepo(repo)}
      </Button>
      <ConfirmDialog
        open={open}
        title={repo === undefined ? m.resumeTitle : m.resumeRepoTitle(repo)}
        description={repo === undefined ? m.resumeText : m.resumeRepoText(repo)}
        confirmLabel={m.resume}
        busy={action.busy}
        error={action.error}
        onOpenChange={change}
        onConfirm={confirm}
      />
    </>
  );
}
