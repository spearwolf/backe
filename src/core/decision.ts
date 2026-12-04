/**
 * Optionen einer Entscheidung (`backe.md §2.25`): maschinenlesbar aus `decision.options` und
 * `decision.recommended`, ersatzweise aus dem Body. CLI und UI zeigen und beantworten damit
 * dieselben Optionen.
 */
import { z } from 'zod';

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
