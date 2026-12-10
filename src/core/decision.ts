/**
 * Entscheidungen (rueckfragen.md §2.11): Optionen aus dem Feld `decision`, die Antwort als eine
 * Operation `issue.decide`, der Fragebogen als Ansicht. CLI und UI zeigen und beantworten damit
 * dieselben Optionen. Entscheidungen ohne Typ (`props.kind: decision`, `backe.md §2.25`) laufen
 * über die Funktionen mit `legacy` im Namen, bis die Umstellung sie ersetzt.
 */
import type { z } from 'zod';
import type { OpOf } from '../ops/operation.ts';
import type { BacklogSnapshot } from '../store/snapshot.ts';
import { compareCodeUnits } from './compare.ts';
import { m } from './decision.messages.ts';
import { BackeError } from './errors.ts';
import { sameValue } from './same-value.ts';
import {
  type DecisionOptionSchema,
  DecisionOptionsSchema,
  type Issue,
  type PropValue,
} from './schemas.ts';
import { isSettled, moveSteps, type State } from './state.ts';

export { DECISION_KEY_RE, DecisionOptionSchema, DecisionOptionsSchema } from './schemas.ts';

export type DecisionOption = z.infer<typeof DecisionOptionSchema>;

export type DecisionView = { options: DecisionOption[]; recommended?: string };

/** Optionen und Vorschlag einer Entscheidung aus dem Feld `decision`; ohne Feld keine. */
export function decisionView(issue: Pick<Issue, 'decision'>): DecisionView {
  const d = issue.decision;
  if (d === undefined) return { options: [] };
  return d.recommended === undefined
    ? { options: d.options }
    : { options: d.options, recommended: d.recommended };
}

/** Eine Antwort, wie CLI und UI sie entgegennehmen: Optionen oder eigene Antwort, dazu Begründung. */
export type IssueDecideInput = { choice?: string[]; own?: string; reason?: string };

/** Wirft, wenn `issue` keine Entscheidung ist (`decision` falsch) oder schon erledigt. */
function assertOpen(issue: Pick<Issue, 'id' | 'state'>, decision: boolean): void {
  if (!decision) throw new BackeError('validation', m.notADecision(issue.id));
  if (isSettled(issue.state)) {
    throw new BackeError('validation', m.decisionSettled(issue.id, issue.state));
  }
}

/** Wirft, wenn `issue` keine offene Entscheidung mit `type: decision` ist. */
function assertOpenDecision(issue: Pick<Issue, 'id' | 'state' | 'type'>): void {
  assertOpen(issue, issue.type === 'decision');
}

/**
 * Die Antwort auf eine Entscheidung als `issue.decide` (rueckfragen.md §2.11.3, §2.8): Optionen in
 * der Reihenfolge der Optionen, jede höchstens einmal, mehrere nur bei `decision.multi`; eine eigene
 * Antwort nur bei `decision.own`. `by` und `at` setzt der Write aus Akteur und Uhr.
 */
export function decisionAnswerOp(
  issue: Pick<Issue, 'id' | 'state' | 'type' | 'decision' | 'answer'>,
  input: IssueDecideInput,
): OpOf<'issue.decide'> {
  assertOpenDecision(issue);
  const choice = input.choice ?? [];
  const own = input.own?.trim();
  if ((choice.length === 0) === (own === undefined) || own === '') {
    throw new BackeError('usage', m.decisionNeedsAnswer);
  }
  const decision = issue.decision ?? { options: [] };
  const reason = input.reason?.trim();
  const answer: OpOf<'issue.decide'>['answer'] = {};
  if (own !== undefined) {
    if (decision.own !== true)
      throw new BackeError('validation', m.decisionOwnNotAllowed(issue.id));
    answer.own = own;
  } else {
    const keys = decision.options.map((o) => o.key);
    const unknown = choice.find((key) => !keys.includes(key));
    if (unknown !== undefined) {
      throw new BackeError('validation', m.decisionUnknownOption(unknown, keys.join(', ')));
    }
    const repeated = choice.find((key, n) => choice.indexOf(key) !== n);
    if (repeated !== undefined) {
      throw new BackeError('validation', m.decisionRepeatedOption(repeated));
    }
    const chosen = keys.filter((key) => choice.includes(key));
    if (decision.multi === true) answer.chosen = chosen;
    else if (chosen.length === 1) answer.chosen = chosen[0];
    else throw new BackeError('validation', m.decisionSingleChoice(issue.id));
  }
  if (reason !== undefined && reason !== '') answer.reason = reason;
  return { op: 'issue.decide', id: issue.id, answer };
}

/** Lauf aus `backstube.ask.run` eines Issues, wenn es einen trägt. */
export const askRun = (issue: Issue): unknown => {
  const ask = issue.props?.['backstube.ask'];
  return typeof ask === 'object' && ask !== null && !Array.isArray(ask) ? ask.run : undefined;
};

/** Eine Entscheidung, die die Triage beantwortet hat und gegen die noch kein Veto steht (§2.11.4). */
export const isTriageAnswered = (issue: Issue): boolean =>
  issue.type === 'decision' &&
  issue.state === 'done' &&
  issue.props?.['backstube.route'] === 'answered' &&
  issue.props?.['backstube.vetoed'] !== true;

/**
 * Der Fragebogen um `issue` (rueckfragen.md §2.11.5): die übrigen offenen Entscheidungen mit
 * derselben `backstube.ask.run`, nach Anlagedatum, dann ID. Mit `triaged` kommen die dazu, die die
 * Triage schon beantwortet hat (`isTriageAnswered`); sie stehen mit ihrer Antwort und dem Veto da.
 */
export function questionnaire(
  s: Pick<BacklogSnapshot, 'issues'>,
  issue: Issue,
  opts: { triaged?: boolean } = {},
): Issue[] {
  const run = askRun(issue);
  if (run === undefined) return [];
  const listed = (i: Issue) =>
    (!isSettled(i.state) && i.type === 'decision') ||
    (opts.triaged === true && isTriageAnswered(i));
  return [...s.issues.values()]
    .map((e) => e.data)
    .filter((i) => i.id !== issue.id && listed(i) && askRun(i) === run)
    .sort((a, b) => compareCodeUnits(a.created, b.created) || compareCodeUnits(a.id, b.id));
}

// --- Optionen aus dem Body -----------------------------------------------------------------------

const MARKER = /\s*\((?:vorschlag|empfehlung|empfohlen|recommended|proposal)\)\s*/i;
const SEP = '[—–:.)-]';
const KEYED = new RegExp(`^(?:Option\\s+)?([A-Za-z0-9]{1,3})\\s*${SEP}\\s*(.+)$`);
const KEY_ONLY = /^(?:Option\s+)?([A-Za-z0-9]{1,3})\s*[:.)]?$/;
const PROPOSAL_LINE =
  /\*\*(?:Vorschlag|Empfehlung|Recommendation|Recommended|Proposal):?\*\*:?\s*(?:Option\s+)?([A-Za-z0-9_-]+)/i;

const rest = (text: string): string => text.replace(/^[\s:—–-]+/, '').trim();
const cleanTitle = (text: string): string =>
  text
    .replace(/:\s*$/, '')
    .replace(/\.\s*$/, '')
    .trim();

/** Optionen aus dem Body einer Entscheidung, wie Worker und Backstube sie schreiben. */
function optionsFromBody(body: string): DecisionView {
  const options: DecisionOption[] = [];
  let recommended: string | undefined;
  const add = (key: string, title: string, consequence: string) => {
    if (options.some((o) => o.key === key)) return;
    const marked = MARKER.test(title);
    const clean = cleanTitle(title.replace(MARKER, ' '));
    if (clean === '') return;
    if (marked && recommended === undefined) recommended = key;
    options.push({ key, title: clean, consequence: consequence.trim() });
  };
  for (const [, key, title, tail] of body.matchAll(/^\s*(\d+)\.\s+\*\*(.+?)\*\*(.*)$/gm)) {
    add(key as string, title as string, rest(tail as string));
  }
  for (const [, bold, tail] of body.matchAll(/^\s*[-*]\s+\*\*(.+?)\*\*(.*)$/gm)) {
    const keyed = KEYED.exec((bold as string).trim());
    if (keyed !== null) {
      add(keyed[1] as string, keyed[2] as string, rest(tail as string));
      continue;
    }
    const keyOnly = KEY_ONLY.exec((bold as string).trim());
    if (keyOnly !== null) add(keyOnly[1] as string, rest(tail as string), '');
  }
  // Entscheidungen der Backstube: `- <wert>: <Text>` unter `Options:`.
  const block = /^Options:\n((?:- .*(?:\n|$))+)/m.exec(body)?.[1] ?? '';
  for (const [, key, text] of block.matchAll(/^- ([\w-]+): (.*)$/gm)) {
    add(key as string, key as string, text as string);
  }
  if (recommended === undefined) {
    const named = PROPOSAL_LINE.exec(body)?.[1];
    if (named !== undefined && options.some((o) => o.key === named)) recommended = named;
  }
  return recommended === undefined ? { options } : { options, recommended };
}

// --- Entscheidungen ohne Typ (`props.kind: decision`, backe.md §2.25) ---------------------------

const untyped = (issue: Pick<Issue, 'type' | 'props'>): boolean =>
  issue.type === undefined && issue.props?.kind === 'decision';

/**
 * Eine Entscheidung ohne Typ: `props.kind: decision` statt `type: decision`, nur in einem Backlog
 * der Formatversion 1; ab Version 2 ist ein solches Issue eine Aufgabe (backe.md §2.25).
 */
export const isLegacyDecision = (issue: Pick<Issue, 'type' | 'props'>, version: number): boolean =>
  version < 2 && untyped(issue);

function legacyOptions(raw: unknown): DecisionOption[] | undefined {
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  const parsed = DecisionOptionsSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/**
 * Optionen einer Entscheidung ohne Typ: aus `decision.options` und `decision.recommended` in den
 * Properties; ungültige oder fehlende fallen auf den Body zurück.
 */
export function legacyDecisionView(
  props: Readonly<Record<string, unknown>> | undefined,
  body: string,
): DecisionView {
  const listed = legacyOptions(props?.['decision.options']);
  if (listed === undefined) return optionsFromBody(body);
  const rec = props?.['decision.recommended'];
  return typeof rec === 'string' && listed.some((o) => o.key === rec)
    ? { options: listed, recommended: rec }
    : { options: listed };
}

/**
 * Eine Eskalation der Backstube ohne Optionen, wie sie vor `decision.options` entstand: Sie nimmt
 * nur `continue` (`backstube.md §2.7.4`). Rückfragen der Worker legt der Worker an, nicht die
 * Backstube.
 */
export function legacyTakesContinue(
  issue: { creator: string; props?: Readonly<Record<string, unknown>> | undefined },
  view: DecisionView,
): boolean {
  return (
    issue.creator === 'backstube' &&
    view.options.length === 0 &&
    issue.props?.['backstube.asked_by'] === undefined
  );
}

/**
 * Wirft, wenn `issue` keine offene Entscheidung ohne Typ ist; die Formatversion prüft der Aufrufer
 * (`isLegacyDecision`).
 */
function assertOpenLegacyDecision(issue: Pick<Issue, 'id' | 'state' | 'type' | 'props'>): void {
  assertOpen(issue, untyped(issue));
}

/** Was eine offene Entscheidung zeigt und annimmt, ob mit Typ oder ohne. */
export type OpenDecisionView = DecisionView & { own: boolean; multi: boolean };

type DecisionIssue = Pick<Issue, 'id' | 'state' | 'creator' | 'type' | 'decision' | 'props'>;

/**
 * Optionen, Vorschlag und erlaubte Antworten einer offenen Entscheidung: mit Typ aus `decision`,
 * ohne Typ (Formatversion `version` unter 2) aus Properties oder `body`, eine Eskalation der
 * Backstube ohne Optionen mit `continue`. `undefined`, wenn `issue` keine Entscheidung oder schon
 * erledigt ist.
 */
export function openDecisionView(
  issue: DecisionIssue,
  body: string,
  version: number,
): OpenDecisionView | undefined {
  if (isSettled(issue.state)) return undefined;
  if (issue.type === 'decision') {
    const { own, multi } = issue.decision ?? {};
    return { ...decisionView(issue), own: own === true, multi: multi === true };
  }
  if (!isLegacyDecision(issue, version)) return undefined;
  const view = legacyDecisionView(issue.props, body);
  const options = legacyTakesContinue(issue, view)
    ? [{ key: 'continue', title: 'continue', consequence: '' }]
    : view.options;
  return { ...view, options, own: issue.creator !== 'backstube', multi: false };
}

/** Wie `openDecisionView`, wirft aber, wenn `issue` keine offene Entscheidung ist. */
export function requireOpenDecisionView(
  issue: DecisionIssue,
  body: string,
  version: number,
): OpenDecisionView {
  assertOpen(issue, issue.type === 'decision' || isLegacyDecision(issue, version));
  // Offen und eine Entscheidung: `openDecisionView` liefert dann immer eine Ansicht.
  return openDecisionView(issue, body, version) as OpenDecisionView;
}

/** Die Operationen einer Antwort ohne Typ, im Format des Batches (`backe.md §2.16.6`). */
export type LegacyDecisionAnswerOp =
  | { op: 'comment.add'; id: string; body: string }
  | {
      op: 'issue.edit';
      id: string;
      props: Record<string, { from: PropValue | null; to: PropValue }>;
    }
  | { op: 'issue.move'; id: string; from: State; to: State };

/**
 * Die Antwort auf eine Entscheidung ohne Typ als Batch (`backe.md §2.25`): Kommentar mit Option
 * und Begründung, `decision.chosen`, `done`. CLI (`backe issue decide`) und UI (`ui.md §2.9.6`)
 * schreiben damit denselben Batch; der Kommentar steht in der Sprache des Aufrufers. Eine eigene
 * Antwort nimmt eine Entscheidung der Backstube nicht an (`backstube.md §2.10.1`); eine
 * Eskalation der Backstube ohne Optionen nimmt `continue`. Im strikten Backlog geht der Wechsel
 * über die Nachbarn der Hauptlinie (`backe.md §2.6`).
 */
export function legacyDecisionAnswerOps(
  issue: Pick<Issue, 'id' | 'state' | 'creator' | 'type' | 'props'>,
  body: string,
  input: { choice?: string; own?: string; reason?: string },
  strict = false,
): LegacyDecisionAnswerOp[] {
  assertOpenLegacyDecision(issue);
  if ((input.choice === undefined) === (input.own === undefined)) {
    throw new BackeError('usage', m.decisionNeedsAnswer);
  }
  let value: string;
  let label: string;
  if (input.own !== undefined) {
    if (issue.creator === 'backstube')
      throw new BackeError('validation', m.decisionFixed(issue.id));
    value = input.own.trim();
    if (value === '') throw new BackeError('usage', m.decisionNeedsAnswer);
    label = value;
  } else {
    const view = legacyDecisionView(issue.props, body);
    const all = legacyTakesContinue(issue, view)
      ? [{ key: 'continue', title: 'continue' }]
      : view.options;
    if (all.length === 0) throw new BackeError('validation', m.decisionNoOptions(issue.id));
    const picked = all.find((o) => o.key === input.choice);
    if (picked === undefined) {
      const keys = all.map((o) => o.key).join(', ');
      throw new BackeError('validation', m.decisionUnknownOption(String(input.choice), keys));
    }
    value = picked.key;
    label = picked.title === picked.key ? picked.key : `${picked.key} · ${picked.title}`;
  }
  const reason = input.reason?.trim();
  return [
    {
      op: 'comment.add',
      id: issue.id,
      body: [m.answerComment(label), reason]
        .filter((t) => t !== undefined && t !== '')
        .join('\n\n'),
    },
    {
      op: 'issue.edit',
      id: issue.id,
      props: { 'decision.chosen': { from: issue.props?.['decision.chosen'] ?? null, to: value } },
    },
    ...moveSteps(issue.state, 'done', strict).map(
      ([from, to]): LegacyDecisionAnswerOp => ({ op: 'issue.move', id: issue.id, from, to }),
    ),
  ];
}

/** Eine Frage, die die Triage selbst erledigt hat (`backstube.md §2.10.3`). */
export type TriagedQuestion = {
  id: string;
  title: string;
  route: 'answered' | 'invalid';
  /** Die Wahl aus `answer.chosen`, bei `decision.multi` die Liste; fehlt bei `invalid` und eigener Antwort. */
  chosen?: string | string[];
  /** Ihr Titel bzw. ihre Titel aus `decision.options`, wenn einer sich vom Schlüssel unterscheidet. */
  chosen_title?: string | string[];
  /** Die eigene Antwort aus `answer.own`, statt einer Option. */
  own?: string;
  /** Das fragende Arbeits-Issue aus `backstube.asked_by`. */
  asked_by?: string;
  created: string;
};

const TRIAGE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const TRIAGE_LIST_MAX = 10;

/**
 * »Von der Triage entschieden« (`ui.md §2.18`): Entscheidungen der letzten sieben Tage nach
 * Anlagedatum, die die Triage mit `answered` oder `invalid` erledigt hat und an denen kein Veto
 * steht (rueckfragen.md §2.11.4); neueste oben, höchstens zehn. Das Anlagedatum misst die Zeit wie
 * die Kennzahlen (`backstube.md §2.10.3`), denn die Triage entscheidet eine Frage im Tick nach
 * ihrem Eingang.
 */
export function triagedQuestions(issues: Iterable<Issue>, now: number): TriagedQuestion[] {
  const out: TriagedQuestion[] = [];
  for (const i of issues) {
    const p = i.props ?? {};
    const route = p['backstube.route'];
    if (i.type !== 'decision' || p['backstube.vetoed'] === true) continue;
    if (
      !(route === 'answered' && i.state === 'done') &&
      !(route === 'invalid' && i.state === 'rejected')
    ) {
      continue;
    }
    if (now - Date.parse(i.created) > TRIAGE_WINDOW_MS) continue;
    const chosen = route === 'answered' ? i.answer?.chosen : undefined;
    const own = route === 'answered' ? i.answer?.own : undefined;
    const asked = p['backstube.asked_by'];
    const options = i.decision?.options ?? [];
    const titleOf = (key: string) => options.find((o) => o.key === key)?.title ?? key;
    const titles = typeof chosen === 'string' ? titleOf(chosen) : chosen?.map(titleOf);
    out.push({
      id: i.id,
      title: i.title,
      route,
      ...(chosen === undefined ? {} : { chosen }),
      ...(titles !== undefined && !sameValue(titles, chosen) ? { chosen_title: titles } : {}),
      ...(own === undefined ? {} : { own }),
      ...(typeof asked === 'string' ? { asked_by: asked } : {}),
      created: i.created,
    });
  }
  return out.sort((a, b) => b.created.localeCompare(a.created)).slice(0, TRIAGE_LIST_MAX);
}
