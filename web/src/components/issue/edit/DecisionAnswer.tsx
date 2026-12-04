import { decisionView } from '@backe/core/decision.ts';
import type { IssueJson } from '@backe/ui/api.ts';
import { useId, useState } from 'react';
import { useWrites } from '../../../data/write-context.tsx';
import { m } from '../../../views/issue.messages.ts';
import { Button } from '../../ui/button.tsx';
import { Input } from '../../ui/input.tsx';
import { ActionError } from '../../write/ActionError.tsx';
import { useAction } from '../../write/use-action.ts';

const SETTLED = new Set(['done', 'cancelled']);

/**
 * Antworten auf eine offene Entscheidung (ui.md §2.9.6): je Option ein Knopf, bei einer Eskalation
 * der Backstube »weiter«, dazu eine eigene Antwort. Ein Klick schreibt Kommentar,
 * `decision.chosen` und `done` in einem Batch, die Antwort aus backstube.md §2.10.1.
 */
export function DecisionAnswer({ issue, body }: { issue: IssueJson; body: string | undefined }) {
  const { canWrite, writes } = useWrites();
  const { busy, error, run } = useAction();
  const [own, setOwn] = useState('');
  const [note, setNote] = useState('');
  const ownId = useId();
  const noteId = useId();
  const props = issue.props ?? {};
  if (!canWrite || props.kind !== 'decision' || SETTLED.has(issue.state)) return null;

  // Entscheidungen der Backstube nehmen nur ihre festen Werte an; eine eigene Antwort gäbe es nicht.
  const fixed = issue.creator === 'backstube';
  const escalation = fixed && props['backstube.asked_by'] === undefined;
  const choices = [
    ...decisionView(props, body ?? '').options.map((o) => ({
      value: o.key,
      label: `${o.key} · ${(o.title === o.key ? o.consequence : o.title).replace(/\.$/, '')}`,
    })),
    ...(escalation ? [{ value: 'continue', label: m.answerContinue }] : []),
  ];
  const chosen = props['decision.chosen'];
  const answer = (value: string, label: string) =>
    run(() =>
      writes.run('batch', {
        ops: [
          {
            op: 'comment.add',
            id: issue.id,
            body: [m.answerComment(label), note.trim()].filter((t) => t !== '').join('\n\n'),
          },
          {
            op: 'issue.edit',
            id: issue.id,
            props: { 'decision.chosen': { from: chosen ?? null, to: value } },
          },
          { op: 'issue.move', id: issue.id, from: issue.state, to: 'done' },
        ],
      }),
    );

  return (
    <section
      aria-labelledby="decision-answer"
      className="space-y-2 rounded-md border border-l-4 border-l-brand p-3"
    >
      <h2 id="decision-answer" className="text-sm font-semibold">
        {m.answerTitle}
      </h2>
      <p className="text-xs text-muted-foreground">{m.answerHint}</p>
      <div className="flex flex-wrap gap-2">
        {choices.map((c) => (
          <Button
            key={c.value}
            type="button"
            size="sm"
            disabled={busy}
            onClick={() => void answer(c.value, c.label)}
          >
            {c.label}
          </Button>
        ))}
      </div>
      {!fixed && (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (own.trim() !== '') void answer(own.trim(), own.trim());
          }}
        >
          <div className="grid min-w-48 flex-1 gap-1 text-xs">
            <label htmlFor={ownId}>{m.answerOwn}</label>
            <Input
              id={ownId}
              value={own}
              onChange={(e) => setOwn(e.target.value)}
              disabled={busy}
            />
          </div>
          <Button type="submit" size="sm" variant="outline" disabled={busy || own.trim() === ''}>
            {m.answerSubmit}
          </Button>
        </form>
      )}
      <div className="grid gap-1 text-xs">
        <label htmlFor={noteId}>{m.answerNote}</label>
        <Input id={noteId} value={note} onChange={(e) => setNote(e.target.value)} disabled={busy} />
      </div>
      <ActionError error={error} />
    </section>
  );
}
