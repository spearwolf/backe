import {
  decisionAnswerOp,
  isLegacyDecision,
  isTriageAnswered,
  legacyDecisionAnswerOps,
  questionnaire,
} from '@backe/core/decision.ts';
import { isSettled } from '@backe/core/state.ts';
import type { IssueJson } from '@backe/ui/api.ts';
import { useEffect, useId, useMemo, useState } from 'react';
import { useLinkClick } from '../../../app/router.ts';
import { routeHref } from '../../../app/routes.ts';
import { fetchIssue } from '../../../data/issue-api.ts';
import { useStore } from '../../../data/store-context.tsx';
import { useSignal } from '../../../data/use-signal.ts';
import { useWrites } from '../../../data/write-context.tsx';
import { cn } from '../../../lib/utils.ts';
import { m } from '../../../views/issue.messages.ts';
import { Button } from '../../ui/button.tsx';
import { Input } from '../../ui/input.tsx';
import { ActionError } from '../../write/ActionError.tsx';
import { useAction } from '../../write/use-action.ts';
import { Author } from '../parts.tsx';
import {
  AnsweredQuestion,
  DecisionResult,
  type Question,
  QuestionCards,
  questionOf,
} from './DecisionQuestion.tsx';

/**
 * Offen ist eine Entscheidung (`type: decision`, ersatzweise `props.kind: decision` in einem
 * Backlog der Version 1), die nicht erledigt ist (rueckfragen.md §2.11, backstube.md §2.10.1).
 * `version` ist die Formatversion aus der Backlog-Config; ohne geladene Config zählt nur der Typ.
 */
const isOpen = (issue: IssueJson, version: number | undefined): boolean =>
  (issue.type === 'decision' || (version !== undefined && isLegacyDecision(issue, version))) &&
  !isSettled(issue.state);

export const isOpenDecision = (
  issue: IssueJson | undefined,
  version: number | undefined,
): issue is IssueJson => issue !== undefined && isOpen(issue, version);

/**
 * »Deine« ist eine offene Entscheidung nur, wenn sie dir zugewiesen ist (backstube.md §2.10.1);
 * ohne eigenes Handle ist keine deine. Nur dann tragen Block und Vorlage den Bernstein.
 */
export const isYourDecision = (
  issue: IssueJson | undefined,
  me: string | null,
  version: number | undefined,
): boolean => isOpenDecision(issue, version) && me !== null && issue.assignee === me;

/** Eine Antwort auf eine Frage: Optionen (bei `multi` mehrere) oder eigener Text. */
type Answer = { choice: string[] } | { own: string };

/**
 * Der Block »Deine Entscheidung« (ui.md §2.9.6): je Option eine Karte mit Schlüssel, Titel, Folge
 * und »Wählen«, der Vorschlag vorn. Mit Typ kommen Optionen und Eigene Antwort aus `decision`, die
 * Antwort schreibt `issue_decide` (rueckfragen.md §2.11.3). Gehört die Frage zu einem Fragebogen
 * (§2.11.5), stehen alle seine offenen Fragen im Block, dazu die von der Triage beantworteten mit
 * Antwort und Veto; ein einziges »Wählen« schreibt je beantworteter Frage ein `issue.decide` in
 * einem Batch, die übrigen bleiben offen. Ohne Typ (Backlog der Version 1) schreibt »Wählen«
 * Kommentar, `decision.chosen` und `done` in einem Batch (backe.md §2.25). Ohne Schreibrecht stehen
 * die Optionen ohne Knöpfe da. Ist die Entscheidung nicht deine, heißt der Block »Entscheidung«,
 * nennt ihren Assignee und bleibt ohne Bernstein.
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
  const config = useSignal(store.config);
  const strict = config?.workflow.strict ?? false;
  const version = config?.version;
  const snapshot = useSignal(store.toSnapshot);
  const go = useLinkClick();
  const [ownTexts, setOwnTexts] = useState<Record<string, string>>({});
  const [picks, setPicks] = useState<Record<string, string[]>>({});
  const [note, setNote] = useState('');
  const headingId = useId();
  const noteId = useId();
  const others = useMemo(
    () =>
      snapshot !== undefined && issue.type === 'decision'
        ? questionnaire(snapshot, issue, { triaged: true })
        : [],
    [snapshot, issue],
  );

  const open = isOpen(issue, version);
  const triaged = isTriageAnswered(issue);
  const entries = [issue, ...others];
  const openQuestions = entries
    .filter((i) => isOpen(i, version))
    .map((i) => questionOf(i, i === issue ? (body ?? '') : ''));
  if (openQuestions.length === 0) {
    if (issue.type !== 'decision') return null;
    return <DecisionResult issue={issue} veto={triaged} />;
  }
  const typed = issue.type === 'decision';
  // Eine Auswahl mit einem Knopf für alle Fragen; sonst antwortet der Klick auf eine Option sofort.
  const select = openQuestions.length > 1 || openQuestions.some((q) => q.multi);
  const reason = note.trim() === '' ? {} : { reason: note.trim() };

  const decide = (q: Question, input: Answer) => {
    const chosen = (list: string[]) => {
      const [only, ...rest] = list;
      return q.multi || only === undefined || rest.length > 0 ? list : only;
    };
    return run(() =>
      writes.run('issue_decide', {
        id: q.issue.id,
        ...('own' in input ? { own: input.own } : { chosen: chosen(input.choice) }),
        ...reason,
      }),
    );
  };
  // Derselbe Batch wie `backe issue decide` ohne Typ (backe.md §2.25).
  const decideLegacy = (q: Question, input: { choice: string } | { own: string }) =>
    run(() =>
      writes.run('batch', {
        ops: legacyDecisionAnswerOps(q.issue, body ?? '', { ...input, ...reason }, strict),
      }),
    );
  const choose = (q: Question, key: string) =>
    typed ? decide(q, { choice: [key] }) : decideLegacy(q, { choice: key });
  const chooseOwn = (q: Question, own: string) =>
    typed ? decide(q, { own }) : decideLegacy(q, { own });

  const answers = openQuestions.flatMap((q): { q: Question; input: Answer }[] => {
    const keys = picks[q.issue.id] ?? [];
    const own = (ownTexts[q.issue.id] ?? '').trim();
    const order = q.issue.decision?.options.map((o) => o.key) ?? [];
    if (keys.length > 0) return [{ q, input: { choice: order.filter((k) => keys.includes(k)) } }];
    return own === '' ? [] : [{ q, input: { own } }];
  });
  const submit = () => {
    const only = answers[0];
    if (openQuestions.length === 1 && only !== undefined) return decide(only.q, only.input);
    // Jede beantwortete Frage ein eigenes `issue.decide`, alle in einem Commit; `at` setzt der Write.
    return run(() =>
      writes.run('batch', {
        ops: answers.map(({ q, input }) => decisionAnswerOp(q.issue, { ...input, ...reason })),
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
  const yours = openQuestions.some((q) => isYourDecision(q.issue, me, version));
  const several = entries.length > 1;

  const questions = entries.map((i) => {
    const q = openQuestions.find((x) => x.issue === i);
    if (q === undefined)
      return <AnsweredQuestion key={i.id} issue={i} veto={isTriageAnswered(i)} />;
    return (
      <QuestionCards
        key={i.id}
        q={q}
        select={select}
        titled={several}
        yours={yours}
        canWrite={canWrite}
        busy={busy}
        picked={picks[i.id] ?? []}
        ownText={ownTexts[i.id] ?? ''}
        onPick={(key, on) => setPick(q, key, on)}
        onOwn={(text) => setOwn(q, text)}
        onChoose={(key) => void choose(q, key)}
        onOwnSubmit={(text) => void chooseOwn(q, text)}
      />
    );
  });
  const noteField = canWrite && (
    <div className="grid gap-1 text-xs">
      <label htmlFor={noteId}>{select && several ? m.answerNoteAll : m.answerNote}</label>
      <Input id={noteId} value={note} onChange={(e) => setNote(e.target.value)} disabled={busy} />
    </div>
  );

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
      {open && body !== undefined && body !== '' && (
        <a
          href={href ?? '#issue-description'}
          {...(href === undefined ? {} : { onClick: go(href) })}
          className="inline-block text-xs underline underline-offset-2"
        >
          {m.readTemplate}
        </a>
      )}
      {select ? (
        // Enter in einem Textfeld schickt die Auswahl ab, wie das Feld »Eigene Antwort« allein.
        <form
          className="space-y-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (canWrite && answers.length > 0) void submit();
          }}
        >
          {questions}
          {noteField}
          {canWrite && (
            <>
              <Button type="submit" size="sm" disabled={busy || answers.length === 0}>
                {m.chooseShort}
              </Button>
              {several && <p className="text-xs text-muted-foreground">{m.answerStaysOpen}</p>}
            </>
          )}
        </form>
      ) : (
        <>
          {questions}
          {noteField}
        </>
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
  const store = useStore();
  const issue = useSignal(store.issues.get(id));
  const version = useSignal(store.config)?.version;
  return isOpenDecision(issue, version) ? <RemoteDecision issue={issue} backlog={backlog} /> : null;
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
    if (
      snapshot !== undefined &&
      issue?.type === 'decision' &&
      isOpenDecision(issue, snapshot.config.version)
    ) {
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
