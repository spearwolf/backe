import { decisionView } from '@backe/core/decision.ts';
import type { IssueJson } from '@backe/ui/api.ts';
import { useMemo } from 'react';
import { triageDecided } from '../../app/loop-model.ts';
import { useStore } from '../../data/store-context.tsx';
import { useSignal } from '../../data/use-signal.ts';
import { useWrites } from '../../data/write-context.tsx';
import { m } from '../../views/loop.messages.ts';
import { optionLabel } from '../issue/edit/DecisionAnswer.tsx';
import { useFocusRescue } from '../issue/edit/use-focus-return.ts';
import { Button } from '../ui/button.tsx';
import { ActionError } from '../write/ActionError.tsx';
import { useAction } from '../write/use-action.ts';
import { IssueLink } from './IssueLink.tsx';

/**
 * Was die Triage gewählt hat: die Option aus `answer.chosen` mit Titel, bei Mehrfachauswahl alle,
 * ihre eigene Antwort aus `answer.own`, bei `invalid` »ungültig« (rueckfragen.md §2.11.4).
 */
function verdict(q: IssueJson): string | undefined {
  if (q.props?.['backstube.route'] === 'invalid') return m.triageInvalid;
  if (q.answer?.own !== undefined) return m.triageChose(q.answer.own);
  const chosen = q.answer?.chosen;
  if (chosen === undefined) return undefined;
  const { options } = decisionView(q);
  const label = (key: string) => {
    const option = options.find((o) => o.key === key);
    return option === undefined ? key : optionLabel(option);
  };
  return m.triageChose([chosen].flat().map(label).join(', '));
}

/**
 * »Von der Triage entschieden« (ui.md §2.18): die Fragen, die die Triage zuletzt selbst erledigt
 * hat, mit Veto. Das Veto öffnet die Frage wieder; buchen tut es die Backstube im nächsten Tick
 * (backstube.md §2.10.3). Verschwindet die Zeile samt Fokus, geht er ans nächste Veto, nach dem
 * letzten an den Hinweis, dass die Liste leer ist.
 */
export function TriagePanel({ backlog, now }: { backlog: string; now: number }) {
  const snapshot = useSignal(useStore().toSnapshot);
  const rows = useMemo(
    () => (snapshot === undefined ? [] : triageDecided(snapshot, now)),
    [snapshot, now],
  );
  const rescue = useFocusRescue<HTMLElement>();
  return (
    <section ref={rescue} aria-labelledby="loop-triage" className="rounded-md border">
      <h2 id="loop-triage" className="border-b px-2 py-1.5 text-sm font-semibold">
        {m.triageDecided}
      </h2>
      {rows.length === 0 ? (
        <p tabIndex={-1} data-focus-return className="px-2 py-1.5 text-sm text-muted-foreground">
          {m.nothingTriaged}
        </p>
      ) : (
        <ul>
          {rows.map((q) => (
            <Row key={q.id} backlog={backlog} question={q} />
          ))}
        </ul>
      )}
    </section>
  );
}

function Row({ backlog, question: q }: { backlog: string; question: IssueJson }) {
  const { canWrite, writes } = useWrites();
  const { busy, error, run } = useAction();
  const asker = q.props?.['backstube.asked_by'];
  const said = verdict(q);
  // Neutraler Rand: Die Fragen sind erledigt; Lila gehört der laufenden Arbeit (ui.md §2.13).
  return (
    <li className="border-b border-l-4 border-l-muted-foreground px-2 py-1.5 text-sm">
      <div className="flex flex-wrap items-center gap-x-2">
        <IssueLink backlog={backlog} id={q.id} />
        {said !== undefined && <span className="font-medium">{said}</span>}
        {canWrite && (
          <Button
            type="button"
            size="xs"
            variant="outline"
            className="ml-auto"
            aria-label={m.vetoOf(q.id)}
            data-focus-return
            disabled={busy}
            onClick={() => void run(() => writes.run('issue_reopen', { id: q.id }))}
          >
            {m.veto}
          </Button>
        )}
      </div>
      <span className="block min-w-0 truncate" title={q.title}>
        {q.title}
      </span>
      {typeof asker === 'string' && (
        <p className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
          <span>{m.attentionFor}</span>
          <IssueLink backlog={backlog} id={asker} />
        </p>
      )}
      <ActionError error={error} />
    </li>
  );
}
