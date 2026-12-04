/**
 * Optionen einer Entscheidung (`backe.md §2.25`): maschinenlesbar aus `decision.options` und
 * `decision.recommended`, ersatzweise aus dem Body. CLI und UI zeigen und beantworten damit
 * dieselben Optionen.
 */
import { z } from 'zod';
import { m } from './decision.messages.ts';
import { BackeError } from './errors.ts';
import type { Issue, PropValue } from './schemas.ts';
import { moveSteps, type State } from './state.ts';

/** Schlüssel einer Option: der Wert, den die Antwort nach `decision.chosen` schreibt. */
export const DECISION_KEY_RE = /^[A-Za-z0-9_-]{1,24}$/;

export const DecisionOptionSchema = z.object({
  key: z.string().regex(DECISION_KEY_RE),
  title: z.string().trim().min(1),
  consequence: z.string().trim(),
});

export const DecisionOptionsSchema = z
  .array(DecisionOptionSchema)
  .min(2)
  .max(5)
  .refine((list) => new Set(list.map((o) => o.key)).size === list.length, 'duplicate key');

export type DecisionOption = z.infer<typeof DecisionOptionSchema>;

export type DecisionView = {
  options: DecisionOption[];
  recommended?: string;
  /** Woher die Optionen kommen: Properties, Body oder keine. */
  source: 'props' | 'body' | 'none';
};

function fromProps(raw: unknown): DecisionOption[] | undefined {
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

function fromBody(body: string): { options: DecisionOption[]; recommended?: string } {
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

/** Optionen und Vorschlag einer Entscheidung; ungültige Properties fallen auf den Body zurück. */
export function decisionView(
  props: Readonly<Record<string, unknown>> | undefined,
  body: string,
): DecisionView {
  const listed = fromProps(props?.['decision.options']);
  if (listed !== undefined) {
    const rec = props?.['decision.recommended'];
    return typeof rec === 'string' && listed.some((o) => o.key === rec)
      ? { options: listed, recommended: rec, source: 'props' }
      : { options: listed, source: 'props' };
  }
  const parsed = fromBody(body);
  if (parsed.options.length === 0) return { options: [], source: 'none' };
  return { ...parsed, source: 'body' };
}

/**
 * Eine Eskalation der Backstube ohne Optionen, wie sie vor `decision.options` entstand: Sie nimmt
 * nur `continue` (`backstube.md §2.7.4`). Rückfragen der Worker legt der Worker an, nicht die
 * Backstube.
 */
export function takesContinue(
  issue: { creator: string; props?: Readonly<Record<string, unknown>> | undefined },
  view: DecisionView,
): boolean {
  return (
    issue.creator === 'backstube' &&
    view.options.length === 0 &&
    issue.props?.['backstube.asked_by'] === undefined
  );
}

export type IssueDecideInput = { choice?: string; own?: string; reason?: string };

const SETTLED_DECISION = new Set(['done', 'cancelled', 'rejected']);

/** Wirft, wenn `issue` keine offene Entscheidung ist (`props.kind: decision`, nicht erledigt). */
export function assertOpenDecision(issue: Pick<Issue, 'id' | 'state' | 'props'>): void {
  if (issue.props?.kind !== 'decision') {
    throw new BackeError('validation', m.notADecision(issue.id));
  }
  if (SETTLED_DECISION.has(issue.state)) {
    throw new BackeError('validation', m.decisionSettled(issue.id, issue.state));
  }
}

/** Die Operationen einer Antwort, im Format des Batches (`backe.md §2.16.6`). */
export type DecisionAnswerOp =
  | { op: 'comment.add'; id: string; body: string }
  | {
      op: 'issue.edit';
      id: string;
      props: Record<string, { from: PropValue | null; to: PropValue }>;
    }
  | { op: 'issue.move'; id: string; from: State; to: State };

/**
 * Die Antwort auf eine Entscheidung als Batch (`backe.md §2.25`): Kommentar mit Option und
 * Begründung, `decision.chosen`, `done`. CLI (`backe issue decide`) und UI (`ui.md §2.9.6`)
 * schreiben damit denselben Batch; der Kommentar steht in der Sprache des Aufrufers. Eine eigene
 * Antwort nimmt eine Entscheidung der Backstube nicht an (`backstube.md §2.10.1`); eine
 * Eskalation der Backstube ohne Optionen nimmt `continue`. Im strikten Backlog geht der Wechsel
 * über die Nachbarn der Hauptlinie (`backe.md §2.6`).
 */
export function decisionAnswerOps(
  issue: Pick<Issue, 'id' | 'state' | 'creator' | 'props'>,
  body: string,
  input: IssueDecideInput,
  strict = false,
): DecisionAnswerOp[] {
  assertOpenDecision(issue);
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
    const view = decisionView(issue.props, body);
    const all = takesContinue(issue, view)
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
      ([from, to]): DecisionAnswerOp => ({ op: 'issue.move', id: issue.id, from, to }),
    ),
  ];
}

/** Eine Frage, die die Triage selbst erledigt hat (`backstube.md §2.10.3`). */
export type TriagedQuestion = {
  id: string;
  title: string;
  route: 'answered' | 'invalid';
  /** Die Option der Antwort aus `decision.chosen`; fehlt bei `invalid`. */
  chosen?: string;
  /** Ihr Titel aus `decision.options`, wenn er sich vom Schlüssel unterscheidet. */
  chosen_title?: string;
  /** Das fragende Arbeits-Issue aus `backstube.asked_by`. */
  asked_by?: string;
  created: string;
};

const TRIAGE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const TRIAGE_LIST_MAX = 10;

/**
 * »Von der Triage entschieden« (`ui.md §2.18`): Fragen der letzten sieben Tage nach Anlagedatum,
 * die die Triage mit `answered` oder `invalid` erledigt hat und an denen kein Veto steht; neueste
 * oben, höchstens zehn. Das Anlagedatum misst die Zeit wie die Kennzahlen (`backstube.md
 * §2.10.3`), denn die Triage entscheidet eine Frage im Tick nach ihrem Eingang.
 */
export function triagedQuestions(issues: Iterable<Issue>, now: number): TriagedQuestion[] {
  const out: TriagedQuestion[] = [];
  for (const i of issues) {
    const p = i.props ?? {};
    const route = p['backstube.route'];
    if (p.kind !== 'question' || p['backstube.vetoed'] === true) continue;
    if (
      !(route === 'answered' && i.state === 'done') &&
      !(route === 'invalid' && i.state === 'rejected')
    ) {
      continue;
    }
    if (now - Date.parse(i.created) > TRIAGE_WINDOW_MS) continue;
    const chosen = route === 'answered' ? p['decision.chosen'] : undefined;
    const asked = p['backstube.asked_by'];
    const title =
      typeof chosen === 'string'
        ? decisionView(p, '').options.find((o) => o.key === chosen)?.title
        : undefined;
    out.push({
      id: i.id,
      title: i.title,
      route,
      ...(typeof chosen === 'string' ? { chosen } : {}),
      ...(title !== undefined && title !== chosen ? { chosen_title: title } : {}),
      ...(typeof asked === 'string' ? { asked_by: asked } : {}),
      created: i.created,
    });
  }
  return out.sort((a, b) => b.created.localeCompare(a.created)).slice(0, TRIAGE_LIST_MAX);
}
