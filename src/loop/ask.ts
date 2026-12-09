/**
 * Rückfragen über ACP-Elicitation, rein (`rueckfragen.md §2.2` bis §2.5): Formular lesen, Fragen als
 * Entscheidungs-Issues anlegen, Antworten zurück ins Formular und in den Fortsetzungs-Prompt
 * übersetzen. Prompts und Bodies sind fest englisch (`backstube.md §3.27`).
 */
import type { Answer, Decision, Issue } from '../core/schemas.ts';
import type { State } from '../core/state.ts';
import type { Operation } from '../ops/operation.ts';
import type { AskAnswer, AskDecline, AskForm, AskQuestion } from './runtime/types.ts';

export const ASK_TOOL = 'AskUserQuestion';
export const CONTEXT_LIMIT = 4000;
export const ASK_PROP = 'backstube.ask';
const TITLE_LIMIT = 200;
const FIELD_RE = /^question_(\d+)$/;

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec | undefined =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Rec) : undefined;
const text = (v: unknown): string | undefined =>
  typeof v === 'string' && v !== '' ? v : undefined;

/** Optionen eines Feldes: `oneOf` (Einfach-) bzw. `items.anyOf` (Mehrfachauswahl) mit `const` als Label. */
function readOptions(list: unknown): AskQuestion['options'] | undefined {
  if (!Array.isArray(list) || list.length < 2 || list.length > 4) return undefined;
  const options: AskQuestion['options'] = [];
  for (const entry of list) {
    const label = text(rec(entry)?.const);
    // Das Label wird Optionstitel (eine Zeile) und Antwort an den Worker (eindeutig).
    if (label === undefined || /[\r\n]/.test(label) || options.some((o) => o.label === label))
      return undefined;
    const description = text(rec(entry)?.description);
    options.push(description === undefined ? { label } : { label, description });
  }
  return options;
}

/** Das Formular eines `AskUserQuestion`-Aufrufs, oder der Grund, es abzulehnen (`rueckfragen.md §2.2`). */
export function readAskForm(
  params: unknown,
  toolName: string | undefined,
): Omit<AskForm, 'context'> | { decline: AskDecline } {
  const p = rec(params);
  const toolCallId = typeof p?.toolCallId === 'string' ? p.toolCallId : '';
  // Vor dem Tool-Namen: Eine Rückfrage von Claude Code selbst gehört zu keinem `AskUserQuestion`.
  if (toolCallId.startsWith('confirm_')) return { decline: 'confirm' };
  if (toolName !== ASK_TOOL) return { decline: 'not_ask_user_question' };
  const invalid = { decline: 'invalid_form' } as const;
  const props = rec(rec(p?.requestedSchema)?.properties);
  if (p?.mode !== 'form' || props === undefined) return invalid;
  const fields = Object.keys(props)
    .map((name) => ({ name, n: FIELD_RE.exec(name)?.[1] }))
    .filter((f): f is { name: string; n: string } => f.n !== undefined)
    .sort((a, b) => Number(a.n) - Number(b.n));
  if (fields.length === 0 || fields.length > 4) return invalid;
  const questions: AskQuestion[] = [];
  for (const { name } of fields) {
    const field = rec(props[name]);
    const multi = rec(field?.items)?.anyOf !== undefined;
    const options = readOptions(multi ? rec(field?.items)?.anyOf : field?.oneOf);
    // Bei genau einer Frage steht der Text in `message`, sonst in `description` des Feldes.
    const question =
      text(field?.description) ?? (fields.length === 1 ? text(p.message) : undefined);
    if (options === undefined || question === undefined) return invalid;
    const header = text(field?.title);
    questions.push({
      field: name,
      ...(header === undefined ? {} : { header }),
      question,
      multi,
      options,
    });
  }
  return { toolCallId, questions };
}

/** Kontext des Workers: die letzten `CONTEXT_LIMIT` Zeichen, vorn mit `…` markiert, wenn gekürzt. */
export const workerContext = (buffer: string): string =>
  buffer.length <= CONTEXT_LIMIT ? buffer : `…${buffer.slice(-(CONTEXT_LIMIT - 1))}`;

/** `backstube.ask` einer Frage: der Run und das Formularfeld; ohne beides keine Rückfrage. */
export function askOf(issue: Issue): { run: string; field: string } | undefined {
  const ask = rec(issue.props?.[ASK_PROP]);
  return typeof ask?.run === 'string' && typeof ask.field === 'string'
    ? { run: ask.run, field: ask.field }
    : undefined;
}

const title = (question: string): string => {
  const line =
    question
      .split('\n')
      .find((l) => l.trim() !== '')
      ?.trim() ?? '';
  return line.length <= TITLE_LIMIT ? line : `${line.slice(0, TITLE_LIMIT - 1)}…`;
};

/** Body nach `rueckfragen.md §2.6` ohne Triage. */
function body(
  q: AskQuestion,
  i: { work: Issue; run: string; phase: string; form: AskForm },
): string {
  return [
    '## Question',
    [q.header, q.question].filter((s) => s !== undefined).join('\n\n'),
    '## Options',
    q.options.map((o) => `- **${o.label}**${o.description ? `: ${o.description}` : ''}`).join('\n'),
    '## Worker context',
    i.form.context,
    '## Asked in',
    `Issue ${i.work.id}, phase ${i.phase}, run ${i.run}`,
  ].join('\n\n');
}

/** Platzhalter der `n`-ten Frage im Batch; `executeWrite` liefert darunter ihre ID. */
export const questionRef = (n: number): string => `$q${n}`;

/** Der Batch einer Rückfrage (`rueckfragen.md §2.3`): eine Entscheidung je Frage, Arbeits-Issue nach `blocked`. */
export function questionOps(i: {
  work: Issue;
  run: string;
  phase: string;
  form: AskForm;
  assignee: string;
}): Operation[] {
  const creates: Operation[] = i.form.questions.map((q, n) => ({
    op: 'issue.create',
    ref: questionRef(n),
    type: 'decision',
    title: title(q.question),
    body: body(q, i),
    decision: {
      options: q.options.map((o, k) => ({
        key: String.fromCharCode(97 + k),
        title: o.label,
        consequence: o.description ?? '',
      })),
      own: true,
      ...(q.multi ? { multi: true as const } : {}),
    },
    assignee: i.assignee,
    ...(i.work.projects === undefined ? {} : { projects: i.work.projects }),
    ...(i.work.sprints === undefined ? {} : { sprints: i.work.sprints }),
    props: { 'backstube.asked_by': i.work.id, [ASK_PROP]: { run: i.run, field: q.field } },
  }));
  return [
    ...creates,
    {
      op: 'issue.move',
      id: i.work.id,
      from: i.work.state,
      to: 'blocked',
      blocked_by: creates.map((_, n) => questionRef(n)),
    },
    {
      op: 'issue.edit',
      id: i.work.id,
      props: { 'backstube.status': { from: 'running', to: 'asking' } },
    },
  ];
}

/** Eine gestellte Frage mit ihrem Ausgang; `reason` aus dem Transition-Kommentar bei `rejected`/`cancelled`. */
export type AskedQuestion = {
  id: string;
  field: string;
  title: string;
  decision: Decision;
  state: State;
  answer?: Answer;
  reason?: string;
  byTriage: boolean;
};

/** Titel der gewählten Optionen, in Optionsreihenfolge. */
function chosenTitles(q: AskedQuestion): string[] {
  const keys = [q.answer?.chosen ?? []].flat();
  return q.decision.options.filter((o) => keys.includes(o.key)).map((o) => o.title);
}

const reasonOf = (q: AskedQuestion): string => q.reason || 'no reason given';

/** Inhalt der angenommenen Elicitation nach `rueckfragen.md §2.4`. */
export function acceptContent(qs: AskedQuestion[]): AskAnswer {
  const content: AskAnswer = {};
  for (const q of qs) {
    const custom = `${q.field}_custom`;
    const a = q.answer;
    if (q.state === 'rejected') content[custom] = `Not answered: ${reasonOf(q)}`;
    else if (q.state === 'cancelled') content[custom] = `Withdrawn: ${reasonOf(q)}`;
    // Noch offen, weil der Mensch sie von Hand aus `blocked_by` nahm: keine Wahl, nur der Hinweis.
    else if (q.state !== 'done') content[custom] = `Still open: ${q.id}`;
    else if (a?.own !== undefined) content[custom] = a.reason ? `${a.own}\n\n${a.reason}` : a.own;
    else {
      // Ohne gewählte Option bleibt das Feld leer, statt `""` zu wählen.
      const titles = chosenTitles(q);
      const [first] = titles;
      if (first !== undefined) content[q.field] = q.decision.multi === true ? titles : first;
      if (a?.reason) content[custom] = a.reason;
    }
  }
  return content;
}

export type VetoNote = { question: string; old: string; label: string; note?: string };

function answerLine(q: AskedQuestion, n: number): string {
  const head = `${n}. "${q.title}" →`;
  if (q.state === 'rejected') return `${head} not answered: "${reasonOf(q)}"`;
  if (q.state === 'cancelled') return `${head} withdrawn: "${reasonOf(q)}"`;
  // Fortgesetzt, obwohl die Frage noch offen ist: `backe issue resume` am blockierten Arbeits-Issue
  // oder Blocker von Hand entfernt (`rueckfragen.md §2.5`).
  if (q.state !== 'done') return `${head} still open (${q.id})`;
  const label = q.answer?.own ?? chosenTitles(q).join(', ');
  const note = q.answer?.reason ? `, note: "${q.answer.reason}"` : '';
  return `${head} "${label}" (by ${q.byTriage ? 'triage' : 'human'})${note}`;
}

const vetoLine = (v: VetoNote): string =>
  `The human vetoed the answer to "${v.question}" ("${v.old}") and decided "${v.label}"${
    v.note === undefined ? '' : `, note: "${v.note}"`
  }. Revise what you built on the old answer, then continue the phase.`;

/** Fortsetzungs-Prompt einer geparkten Session (`rueckfragen.md §2.5`, §2.7). */
export function resumePrompt(i: { answers: AskedQuestion[]; vetoes: VetoNote[] }): string {
  const parts = ['Backstube resume.'];
  if (i.answers.length > 0)
    parts.push(
      'Your questions were answered while the session was parked:',
      `${i.answers.map((q, n) => answerLine(q, n + 1)).join('; ')}.`,
      'Continue the phase where you stopped. Do not ask these questions again.',
    );
  parts.push(...i.vetoes.map(vetoLine));
  return parts.join(' ');
}
