import { decisionView, legacyDecisionView, legacyTakesContinue } from '@backe/core/decision.ts';
import type { IssueJson } from '@backe/ui/api.ts';
import { useId } from 'react';
import { cn } from '../../../lib/utils.ts';
import { m } from '../../../views/issue.messages.ts';
import { VetoButton } from '../../loop/VetoButton.tsx';
import { Badge } from '../../ui/badge.tsx';
import { Button } from '../../ui/button.tsx';
import { Input } from '../../ui/input.tsx';
import { Author, Time } from '../parts.tsx';

/** Eine Option, wie die Karte sie zeigt; `label` steht im Namen des Knopfs. */
type Choice = { key: string; heading: string; detail: string; label: string };

type Option = { key: string; title: string; consequence: string };

/** Eine Frage des Blocks: ihre Karten und was sie annimmt. */
export type Question = {
  issue: IssueJson;
  choices: Choice[];
  recommended?: string;
  own: boolean;
  multi: boolean;
};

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
export function questionOf(issue: IssueJson, body: string): Question {
  let options: Option[];
  let recommended: string | undefined;
  let own: boolean;
  let multi = false;
  if (issue.type === 'decision') {
    ({ options, recommended } = decisionView(issue));
    own = issue.decision?.own === true;
    multi = issue.decision?.multi === true;
  } else {
    const view = legacyDecisionView(issue.props ?? {}, body);
    options = legacyTakesContinue(issue, view)
      ? [{ key: 'continue', title: m.answerContinue, consequence: m.continueConsequence }]
      : view.options;
    recommended = view.recommended;
    own = issue.creator !== 'backstube';
  }
  const q = { issue, choices: toChoices(options, recommended), own, multi };
  return recommended === undefined ? q : { ...q, recommended };
}

/**
 * Die Karten einer offenen Frage und, wo erlaubt, ihr Feld »Eigene Antwort«. `select`: Radios oder
 * Checkboxen statt eines Knopfs je Option; geantwortet wird dann für alle Fragen zugleich. `titled`:
 * mehrere Fragen im Block, jede eine Gruppe mit ihrem Titel als Legende.
 */
export function QuestionCards(props: {
  q: Question;
  select: boolean;
  titled: boolean;
  yours: boolean;
  canWrite: boolean;
  busy: boolean;
  picked: string[];
  ownText: string;
  onPick: (key: string, on: boolean) => void;
  onOwn: (text: string) => void;
  onChoose: (key: string) => void;
  onOwnSubmit: (text: string) => void;
}) {
  const { q, select, titled, yours, canWrite, busy, picked, ownText } = props;
  const group = useId();
  const ownId = useId();
  const field = (
    <div className="grid min-w-40 flex-1 gap-1 text-xs">
      <label htmlFor={ownId}>{m.answerOwn}</label>
      <Input
        id={ownId}
        value={ownText}
        onChange={(e) => props.onOwn(e.target.value)}
        disabled={busy}
      />
    </div>
  );
  const cards = (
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
              <Badge variant="outline" className={cn(yours && 'border-attention text-attention')}>
                {m.recommended}
              </Badge>
            )}
          </div>
          {c.heading !== '' && <p className="text-sm font-medium break-words">{c.heading}</p>}
          {c.detail !== '' && (
            <p className="text-xs break-words text-muted-foreground">{c.detail}</p>
          )}
          {canWrite &&
            (select ? (
              <label className="flex items-center gap-2 text-sm">
                <input
                  type={q.multi ? 'checkbox' : 'radio'}
                  name={group}
                  aria-label={m.choose(c.label)}
                  checked={picked.includes(c.key)}
                  disabled={busy}
                  className="accent-primary"
                  onChange={(e) => props.onPick(c.key, e.target.checked)}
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
                onClick={() => props.onChoose(c.key)}
              >
                {m.chooseShort}
              </Button>
            ))}
        </fieldset>
      ))}
    </div>
  );
  // Ein eigenes Formular nur ohne Auswahl; mit Auswahl gehört das Feld zum Formular des Blocks.
  const own =
    canWrite &&
    q.own &&
    (select ? (
      field
    ) : (
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (ownText.trim() !== '') props.onOwnSubmit(ownText);
        }}
      >
        {field}
        <Button type="submit" size="sm" variant="outline" disabled={busy || ownText.trim() === ''}>
          {m.answerSubmit}
        </Button>
      </form>
    ));
  const content = (
    <>
      {cards}
      {own}
    </>
  );
  return titled ? (
    <fieldset className="min-w-0 space-y-2 border-0 p-0">
      <legend className="mb-1 text-sm font-medium break-words">{q.issue.title}</legend>
      {content}
    </fieldset>
  ) : (
    content
  );
}

/** Was eine erledigte Entscheidung antwortet: gewählt oder eigen, von wem, wann, warum. */
function ResultBody({ issue }: { issue: IssueJson }) {
  const { answer } = issue;
  if (answer === undefined) return null;
  const { options } = decisionView(issue);
  const label = (key: string) => {
    const option = options.find((o) => o.key === key);
    return option === undefined ? key : optionLabel(option);
  };
  const given = answer.own ?? [answer.chosen ?? []].flat().map(label).join(', ');
  return (
    <>
      <p className="text-sm break-words">{given}</p>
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
    </>
  );
}

/** Die Antwort einer erledigten Entscheidung allein; mit `veto`, wenn die Triage sie gab. */
export function DecisionResult({ issue, veto }: { issue: IssueJson; veto: boolean }) {
  if (issue.answer === undefined) return null;
  return (
    <section aria-label={m.answerResult} className="space-y-1 rounded-md border p-3">
      <div className="flex items-center gap-2">
        <h2 className="text-sm font-semibold">{m.answerResult}</h2>
        {veto && <VetoButton id={issue.id} />}
      </div>
      <ResultBody issue={issue} />
    </section>
  );
}

/**
 * Eine schon erledigte Frage des Fragebogens mit ihrer Antwort (§2.11.5); `veto` nur, wenn die
 * Triage sie gab. Ohne Antwort steht nichts da.
 */
export function AnsweredQuestion({ issue, veto }: { issue: IssueJson; veto: boolean }) {
  if (issue.answer === undefined) return null;
  return (
    <fieldset className="min-w-0 space-y-1 rounded-md border p-2">
      <legend className="px-1 text-sm font-medium break-words">{issue.title}</legend>
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1 space-y-1">
          <ResultBody issue={issue} />
        </div>
        {veto && <VetoButton id={issue.id} />}
      </div>
    </fieldset>
  );
}
