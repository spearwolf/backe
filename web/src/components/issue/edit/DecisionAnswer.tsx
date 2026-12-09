import {
  decisionAnswerOp,
  decisionView,
  isLegacyDecision,
  legacyDecisionAnswerOps,
  legacyDecisionView,
  legacyTakesContinue,
  questionnaire,
} from '@backe/core/decision.ts';
import { isSettled } from '@backe/core/state.ts';
import type { IssueJson } from '@backe/ui/api.ts';
import { Fragment, useEffect, useId, useState } from 'react';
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
import { Author, Time } from '../parts.tsx';

/**
 * Offen ist eine Entscheidung (`type: decision`, ersatzweise `props.kind: decision` in einem
 * Backlog der Version 1), die nicht erledigt ist (rueckfragen.md §2.11, backstube.md §2.10.1).
 */
const isOpen = (issue: IssueJson): boolean =>
  (issue.type === 'decision' || isLegacyDecision(issue)) && !isSettled(issue.state);

export const isOpenDecision = (issue: IssueJson | undefined): issue is IssueJson =>
  issue !== undefined && isOpen(issue);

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

/** Eine Frage des Blocks: ihre Karten und was sie annimmt. */
type Question = {
  issue: IssueJson;
  choices: Choice[];
  recommended?: string;
  own: boolean;
  multi: boolean;
};

function toChoices(options: Option[], rec: string | undefined): Choice[] {
  const ordered = [
    ...options.filter((o) => o.key === rec),
    ...options.filter((o) => o.key !== rec),
  ];
  return ordered.map(
    (o): Choice => ({
      key: o.key,
      heading: headingOf(o),
      detail: o.title === o.key ? '' : o.consequence,
      label: optionLabel(o),
    }),
  );
}

/**
 * Karten einer Entscheidung, der Vorschlag vorn. Mit Typ kommen Optionen und erlaubte Antworten aus
 * `decision` (rueckfragen.md §2.11.3); ohne Typ aus den Properties, ersatzweise dem Body
 * (backe.md §2.25), und eine Eskalation der Backstube ohne Optionen bekommt `continue` (ui.md §2.9.6).
 */
function questionOf(issue: IssueJson, body: string): Question {
  if (issue.type === 'decision') {
    const view = decisionView(issue);
    const base = {
      issue,
      choices: toChoices(view.options, view.recommended),
      own: issue.decision?.own === true,
      multi: issue.decision?.multi === true,
    };
    return view.recommended === undefined ? base : { ...base, recommended: view.recommended };
  }
  const view = legacyDecisionView(issue.props ?? {}, body);
  const options = legacyTakesContinue(issue, view)
    ? [{ key: 'continue', title: m.answerContinue, consequence: m.continueConsequence }]
    : view.options;
  const base = {
    issue,
    choices: toChoices(options, view.recommended),
    own: issue.creator !== 'backstube',
    multi: false,
  };
  return view.recommended === undefined ? base : { ...base, recommended: view.recommended };
}

/** Wann eine Antwort geschrieben wird, in der Form der Uhr des Servers (`2026-11-18T10:00:05Z`). */
const isoNow = (): string => `${new Date().toISOString().slice(0, 19)}Z`;

type Answer = { choice: string[] } | { own: string };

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
  const store = useStore();
  const strict = useSignal(store.config)?.workflow.strict ?? false;
  const snapshot = useSignal(store.toSnapshot);
  const go = useLinkClick();
  const [ownTexts, setOwnTexts] = useState<Record<string, string>>({});
  const [picks, setPicks] = useState<Record<string, string[]>>({});
  const [note, setNote] = useState('');
  const headingId = useId();
  const noteId = useId();
  if (!isOpen(issue)) return issue.type === 'decision' ? <DecisionResult issue={issue} /> : null;

  const typed = issue.type === 'decision';
  const first = questionOf(issue, body ?? '');
  // Fragen desselben `AskUserQuestion`-Aufrufs stehen mit im Block (rueckfragen.md §2.11.5).
  const siblings = typed && snapshot !== undefined ? questionnaire(snapshot, issue) : [];
  const questions = [first, ...siblings.map((i) => questionOf(i, ''))];
  // Eine Auswahl mit einem Knopf für alle Fragen; sonst antwortet der Klick auf eine Option sofort.
  const selecting = typed && (questions.length > 1 || first.multi);
  const reason = note.trim() === '' ? {} : { reason: note.trim() };

  const answerOne = (q: Question, input: Answer) =>
    typed
      ? run(() =>
          writes.run('issue_decide', {
            id: q.issue.id,
            ...('own' in input
              ? { own: input.own }
              : { chosen: input.choice.length === 1 ? (input.choice[0] as string) : input.choice }),
            ...reason,
          }),
        )
      : run(() =>
          // Derselbe Batch wie `backe issue decide` (backe.md §2.25).
          writes.run('batch', {
            ops: legacyDecisionAnswerOps(
              q.issue,
              body ?? '',
              { ...('own' in input ? input : { choice: input.choice[0] as string }), ...reason },
              strict,
            ),
          }),
        );

  const answers = questions.flatMap((q): { q: Question; input: Answer }[] => {
    const keys = picks[q.issue.id] ?? [];
    const own = (ownTexts[q.issue.id] ?? '').trim();
    const order = q.issue.decision?.options.map((o) => o.key) ?? [];
    if (keys.length > 0) return [{ q, input: { choice: order.filter((k) => keys.includes(k)) } }];
    return own === '' ? [] : [{ q, input: { own } }];
  });
  const submit = () => {
    const only = answers[0];
    if (questions.length === 1 && only !== undefined) return answerOne(only.q, only.input);
    const at = isoNow();
    // Jede beantwortete Frage ein eigenes `issue.decide`, alle in einem Commit.
    return run(() =>
      writes.run('batch', {
        ops: answers.map(({ q, input }) => decisionAnswerOp(q.issue, { ...input, ...reason }, at)),
      }),
    );
  };

  const setPick = (q: Question, key: string, on: boolean) => {
    const id = q.issue.id;
    setOwnTexts((t) => ({ ...t, [id]: '' }));
    setPicks((p) => {
      const was = p[id] ?? [];
      if (!q.multi) return { ...p, [id]: [key] };
      return { ...p, [id]: on ? [...was, key] : was.filter((k) => k !== key) };
    });
  };
  const setOwn = (q: Question, text: string) => {
    setOwnTexts((t) => ({ ...t, [q.issue.id]: text }));
    if (text !== '') setPicks((p) => ({ ...p, [q.issue.id]: [] }));
  };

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
      {questions.map((q) => {
        const id = q.issue.id;
        const cards = () => (
          <div className="grid gap-2">
            {q.choices.map((c) => (
              <fieldset
                key={c.key}
                aria-label={c.label}
                className="min-w-0 space-y-1 rounded-md border bg-card p-2"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-xs break-all">{c.key}</span>
                  {c.key === q.recommended && (
                    <Badge
                      variant="outline"
                      className={cn(yours && 'border-attention text-attention')}
                    >
                      {m.recommended}
                    </Badge>
                  )}
                </div>
                {c.heading !== '' && <p className="text-sm font-medium break-words">{c.heading}</p>}
                {c.detail !== '' && (
                  <p className="text-xs break-words text-muted-foreground">{c.detail}</p>
                )}
                {canWrite &&
                  (selecting ? (
                    <label className="flex items-center gap-2 text-sm">
                      <input
                        type={q.multi ? 'checkbox' : 'radio'}
                        name={`${headingId}-${id}`}
                        aria-label={m.choose(c.label)}
                        checked={(picks[id] ?? []).includes(c.key)}
                        disabled={busy}
                        className="accent-primary"
                        onChange={(e) => setPick(q, c.key, e.target.checked)}
                      />
                      {m.chooseShort}
                    </label>
                  ) : (
                    <Button
                      type="button"
                      size="sm"
                      variant={c.key === q.recommended ? 'default' : 'outline'}
                      aria-label={m.choose(c.label)}
                      disabled={busy}
                      onClick={() => void answerOne(q, { choice: [c.key] })}
                    >
                      {m.chooseShort}
                    </Button>
                  ))}
              </fieldset>
            ))}
          </div>
        );
        const ownId = `${headingId}-own-${id}`;
        const text = ownTexts[id] ?? '';
        const field = () => (
          <div className="grid min-w-40 flex-1 gap-1 text-xs">
            <label htmlFor={ownId}>{m.answerOwn}</label>
            <Input
              id={ownId}
              value={text}
              onChange={(e) => setOwn(q, e.target.value)}
              disabled={busy}
            />
          </div>
        );
        const own =
          canWrite &&
          q.own &&
          (selecting ? (
            field()
          ) : (
            <form
              className="flex flex-wrap items-end gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (text.trim() !== '') void answerOne(q, { own: text });
              }}
            >
              {field()}
              <Button
                type="submit"
                size="sm"
                variant="outline"
                disabled={busy || text.trim() === ''}
              >
                {m.answerSubmit}
              </Button>
            </form>
          ));
        return questions.length > 1 ? (
          <section key={id} aria-label={q.issue.title} className="space-y-2">
            <h3 className="text-sm font-medium break-words">{q.issue.title}</h3>
            {cards()}
            {own}
          </section>
        ) : (
          <Fragment key={id}>
            {cards()}
            {own}
          </Fragment>
        );
      })}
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
      {canWrite && selecting && (
        <Button
          type="button"
          size="sm"
          disabled={busy || answers.length === 0}
          onClick={() => void submit()}
        >
          {m.chooseShort}
        </Button>
      )}
      <ActionError error={error} />
    </section>
  );
}

/** Die Antwort einer erledigten Entscheidung mit Typ: gewählt oder eigen, von wem, wann, warum. */
function DecisionResult({ issue }: { issue: IssueJson }) {
  const { answer } = issue;
  if (answer === undefined) return null;
  const { options } = decisionView(issue);
  const label = (key: string) => {
    const option = options.find((o) => o.key === key);
    return option === undefined ? key : optionLabel(option);
  };
  const given = answer.own ?? [answer.chosen ?? []].flat().map(label).join(', ');
  return (
    <section aria-label={m.answerResult} className="space-y-1 rounded-md border p-3 text-sm">
      <h2 className="text-sm font-semibold">{m.answerResult}</h2>
      <p className="break-words">{given}</p>
      <dl className="grid grid-cols-[auto_1fr] gap-x-2 text-xs">
        <dt className="text-muted-foreground">{m.answeredBy}</dt>
        <dd>
          <Author handle={answer.by} />
        </dd>
        <dt className="text-muted-foreground">{m.answeredAt}</dt>
        <dd>
          <Time iso={answer.at} />
        </dd>
        {answer.reason !== undefined && (
          <>
            <dt className="text-muted-foreground">{m.reason}</dt>
            <dd className="break-words">{answer.reason}</dd>
          </>
        )}
      </dl>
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

/**
 * Die Blöcke mehrerer anderer offener Entscheidungen; die Fragen eines Fragebogens stehen
 * zusammen in einem Block statt je einmal (rueckfragen.md §2.11.5). `own` ist die Entscheidung,
 * deren Block schon woanders steht: ihr Fragebogen entfällt.
 */
export function DecisionsFor(props: { ids: string[]; backlog: string; own?: string }) {
  const { ids, backlog, own } = props;
  const snapshot = useSignal(useStore().toSnapshot);
  const shown = new Set<string>();
  const cover = (id: string) => {
    shown.add(id);
    const issue = snapshot?.issues.get(id)?.data;
    if (snapshot !== undefined && issue?.type === 'decision' && isOpenDecision(issue)) {
      for (const i of questionnaire(snapshot, issue)) shown.add(i.id);
    }
  };
  if (own !== undefined) cover(own);
  return ids.map((id) => {
    if (shown.has(id)) return null;
    cover(id);
    return <DecisionFor key={id} id={id} backlog={backlog} />;
  });
}
