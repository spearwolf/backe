import {
  legacyDecisionAnswerOps,
  legacyDecisionView,
  legacyTakesContinue,
} from '@backe/core/decision.ts';
import { isSettled } from '@backe/core/state.ts';
import type { IssueJson } from '@backe/ui/api.ts';
import { useEffect, useId, useState } from 'react';
import { useLinkClick } from '../../../app/router.ts';
import { routeHref } from '../../../app/routes.ts';
import { fetchIssue } from '../../../data/issue-api.ts';
import { useStore } from '../../../data/store-context.tsx';
import { useSignal } from '../../../data/use-signal.ts';
import { useWrites } from '../../../data/write-context.tsx';
import { cn } from '../../../lib/utils.ts';
import { m } from '../../../views/issue.messages.ts';
import { Badge } from '../../ui/badge.tsx';
import { Button } from '../../ui/button.tsx';
import { Input } from '../../ui/input.tsx';
import { ActionError } from '../../write/ActionError.tsx';
import { useAction } from '../../write/use-action.ts';
import { Author } from '../parts.tsx';

/** Offen ist eine Entscheidung mit `kind: decision`, die nicht erledigt ist (backstube.md §2.10.1). */
export const isOpenDecision = (issue: IssueJson | undefined): issue is IssueJson =>
  issue?.props?.kind === 'decision' && !isSettled(issue.state);

/**
 * »Deine« ist eine offene Entscheidung nur, wenn sie dir zugewiesen ist (backstube.md §2.10.1);
 * ohne eigenes Handle ist keine deine. Nur dann tragen Block und Vorlage den Bernstein.
 */
export const isYourDecision = (issue: IssueJson | undefined, me: string | null): boolean =>
  isOpenDecision(issue) && me !== null && issue.assignee === me;

/** Eine Option, wie die Karte sie zeigt; `label` steht im Namen des Knopfs. */
type Choice = { key: string; heading: string; detail: string; label: string };

type Option = { key: string; title: string; consequence: string };

/** Überschrift einer Option: Zeilen `- <wert>: <Text>` haben keinen eigenen Titel, dann der Text. */
const headingOf = (o: Option) => (o.title === o.key ? o.consequence : o.title);

/**
 * Schlüssel und Überschrift einer Option, wie Knopf und Tab Loop sie nennen. Den Antwortkommentar
 * schreibt `legacyDecisionAnswerOps` wie das CLI.
 */
export function optionLabel(o: Option): string {
  const heading = headingOf(o);
  return heading === '' ? o.key : `${o.key} · ${heading.replace(/\.$/, '')}`;
}

/**
 * Optionen aus `decision.options`, ersatzweise aus dem Body (backe.md §2.25), der Vorschlag vorn.
 * Eine Eskalation der Backstube ohne Optionen bekommt `continue` (ui.md §2.9.6).
 */
function choicesOf(issue: IssueJson, body: string): { choices: Choice[]; recommended?: string } {
  const props = issue.props ?? {};
  const view = legacyDecisionView(props, body);
  const options = legacyTakesContinue(issue, view)
    ? [{ key: 'continue', title: m.answerContinue, consequence: m.continueConsequence }]
    : view.options;
  const rec = view.recommended;
  const ordered = [
    ...options.filter((o) => o.key === rec),
    ...options.filter((o) => o.key !== rec),
  ];
  const choices = ordered.map(
    (o): Choice => ({
      key: o.key,
      heading: headingOf(o),
      detail: o.title === o.key ? '' : o.consequence,
      label: optionLabel(o),
    }),
  );
  return rec === undefined ? { choices } : { choices, recommended: rec };
}

/**
 * Der Block »Deine Entscheidung« (ui.md §2.9.6): je Option eine Karte mit Schlüssel, Titel, Folge
 * und »Wählen«, der Vorschlag vorn. Rückfragen nehmen auch eine eigene Antwort, eine Begründung
 * geht immer. »Wählen« schreibt Kommentar, `decision.chosen` und `done` in einem Batch, die
 * Antwort aus backstube.md §2.10.1. Ohne Schreibrecht stehen die Optionen ohne Knöpfe da. Ist die
 * Entscheidung nicht deine, heißt der Block »Entscheidung«, nennt ihren Assignee und bleibt ohne
 * Bernstein.
 *
 * `foreign`: der Block einer anderen Entscheidung (aus `blocked_by` oder in der Schnellansicht des
 * Tabs Loop) mit ihrer ID und ihrem Titel; »Vorlage lesen« führt dann in ihren Issue-Tab.
 */
export function DecisionAnswer(props: {
  issue: IssueJson;
  body: string | undefined;
  foreign?: { backlog: string };
}) {
  const { issue, body, foreign } = props;
  const { canWrite, me, writes } = useWrites();
  const { busy, error, run } = useAction();
  const strict = useSignal(useStore().config)?.workflow.strict ?? false;
  const go = useLinkClick();
  const [own, setOwn] = useState('');
  const [note, setNote] = useState('');
  const headingId = useId();
  const ownId = useId();
  const noteId = useId();
  if (!isOpenDecision(issue)) return null;

  const { choices, recommended } = choicesOf(issue, body ?? '');
  // Derselbe Batch wie `backe issue decide` (backe.md §2.25).
  const answer = (input: { choice: string } | { own: string }) =>
    run(() =>
      writes.run('batch', {
        ops: legacyDecisionAnswerOps(issue, body ?? '', { ...input, reason: note }, strict),
      }),
    );
  const href =
    foreign === undefined
      ? undefined
      : routeHref({ kind: 'issue', backlog: foreign.backlog, id: issue.id });
  const yours = isYourDecision(issue, me);

  return (
    <section
      {...(foreign === undefined
        ? { 'aria-labelledby': headingId }
        : { 'aria-label': (yours ? m.answerTitleFor : m.decisionTitleFor)(issue.id) })}
      className={cn('space-y-2 rounded-md border p-3', yours && 'border-l-4 border-attention')}
    >
      <h2 id={headingId} className={cn('text-sm font-semibold', yours && 'text-attention')}>
        {yours ? m.answerTitle : m.decisionTitle}
      </h2>
      {href !== undefined && (
        <a
          href={href}
          onClick={go(href)}
          className="block rounded-sm text-sm break-words outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="mr-2 font-mono text-xs text-muted-foreground">{issue.id}</span>
          {issue.title}
        </a>
      )}
      {yours ? (
        canWrite && <p className="text-xs text-muted-foreground">{m.answerHint}</p>
      ) : (
        <dl className="flex gap-1 text-xs">
          <dt className="text-muted-foreground">{m.fieldAssignee}</dt>
          <dd>
            {issue.assignee === undefined ? m.assigneeNone : <Author handle={issue.assignee} />}
          </dd>
        </dl>
      )}
      {body !== undefined && body !== '' && (
        <a
          href={href ?? '#issue-description'}
          {...(href === undefined ? {} : { onClick: go(href) })}
          className="inline-block text-xs underline underline-offset-2"
        >
          {m.readTemplate}
        </a>
      )}
      <div className="grid gap-2">
        {choices.map((c) => (
          <fieldset
            key={c.key}
            aria-label={c.label}
            className="min-w-0 space-y-1 rounded-md border bg-card p-2"
          >
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-xs break-all">{c.key}</span>
              {c.key === recommended && (
                <Badge variant="outline" className={cn(yours && 'border-attention text-attention')}>
                  {m.recommended}
                </Badge>
              )}
            </div>
            {c.heading !== '' && <p className="text-sm font-medium break-words">{c.heading}</p>}
            {c.detail !== '' && (
              <p className="text-xs break-words text-muted-foreground">{c.detail}</p>
            )}
            {canWrite && (
              <Button
                type="button"
                size="sm"
                variant={c.key === recommended ? 'default' : 'outline'}
                aria-label={m.choose(c.label)}
                disabled={busy}
                onClick={() => void answer({ choice: c.key })}
              >
                {m.chooseShort}
              </Button>
            )}
          </fieldset>
        ))}
      </div>
      {canWrite && issue.creator !== 'backstube' && (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (own.trim() !== '') void answer({ own });
          }}
        >
          <div className="grid min-w-40 flex-1 gap-1 text-xs">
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
      {canWrite && (
        <div className="grid gap-1 text-xs">
          <label htmlFor={noteId}>{m.answerNote}</label>
          <Input
            id={noteId}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            disabled={busy}
          />
        </div>
      )}
      <ActionError error={error} />
    </section>
  );
}

/** Body eines Issues vom Server, neu bei jeder Berührung; `undefined`, solange er noch lädt. */
function useIssueBody(backlog: string, id: string): string | undefined {
  const touched = useSignal(useStore().touchCount(id));
  const [got, setGot] = useState<{ id: string; body: string }>();
  // biome-ignore lint/correctness/useExhaustiveDependencies: Jede Berührung (`touched`) lädt neu.
  useEffect(() => {
    let live = true;
    // Ohne Body bleiben die Optionen aus den Properties; der Block steht trotzdem.
    const set = (text: string) => live && setGot({ id, body: text });
    fetchIssue(backlog, id).then(
      (d) => set(d.body ?? ''),
      () => set(''),
    );
    return () => {
      live = false;
    };
  }, [backlog, id, touched]);
  return got?.id === id ? got.body : undefined;
}

function RemoteDecision({ issue, backlog }: { issue: IssueJson; backlog: string }) {
  const body = useIssueBody(backlog, issue.id);
  return <DecisionAnswer issue={issue} body={body} foreign={{ backlog }} />;
}

/**
 * Der Block einer anderen offenen Entscheidung, live aus dem Store, ihr Body vom Server; für ein
 * Issue, das auf sie wartet, und für die Schnellansicht des Tabs Loop (ui.md §2.9.6, §2.18).
 */
export function DecisionFor({ id, backlog }: { id: string; backlog: string }) {
  const issue = useSignal(useStore().issues.get(id));
  return isOpenDecision(issue) ? <RemoteDecision issue={issue} backlog={backlog} /> : null;
}
