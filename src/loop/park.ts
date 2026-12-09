/**
 * Parken und Fortsetzen einer Session mit Rückfrage (`rueckfragen.md §2.4`, §2.5): Buchführung des
 * Parkens (Run `parked`, Arbeits-Issue auf `backstube.status: waiting`, Slot frei), das Ende einer
 * live beantworteten Rückfrage und was der Start einer Phase zum Wiederaufnehmen braucht.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { Issue } from '../core/schemas.ts';
import { listIssueComments } from '../services/comments.ts';
import { openSnapshot } from '../services/read.ts';
import type { BacklogSnapshot } from '../store/snapshot.ts';
import type { Expect } from './actions.ts';
import { type AskedQuestion, askOf, type VetoNote } from './ask.ts';
import { editProps, type WriteDeps, writeIssue } from './backlog-writes.ts';
import { getRun, kvDelete, kvGet, kvSet, type RunRow, updateRun } from './db/tables.ts';
import { answerLabel, isDecision } from './decision-read.ts';
import type { EngineDeps } from './execute.ts';
import { ASK_CALL_PREFIX, ASKED_MS_PREFIX } from './snapshot.ts';
import { isDirectory } from './workdirs.ts';
import { backstubeView } from './workflows.ts';

/** Phasen-Status, die das Parken auf `waiting` setzt; jeder andere bleibt, wie er ist. */
const PARKED_FROM: readonly unknown[] = ['asking', 'running'];

/**
 * Parkt den Run `run`, dann den Status des Issues, nur solange es dasteht wie geplant (`expect`).
 * `asked_ms` schreibt das Parken nicht: Ein geparkter Run läuft nie wieder, die Fortsetzung ist
 * ein neuer Run, dessen Frist ab seinem eigenen Start zählt.
 */
export async function parkRun(
  deps: Pick<EngineDeps, 'db' | 'now'> & WriteDeps,
  t: { issue: string; run: string; expect?: Expect },
): Promise<void> {
  updateRun(deps.db, t.run, {
    status: 'parked',
    ended_at: deps.now().toISOString(),
    asking_since: null,
  });
  await writeIssue(deps, t, (issue) =>
    PARKED_FROM.includes(issue.props?.['backstube.status'])
      ? editProps(issue, { 'backstube.status': 'waiting' })
      : [],
  );
}

/**
 * Ende einer live beantworteten Rückfrage: Die Wartezeit kommt zu `asked_ms:<run>` (sie zählt nicht
 * zu `phase_timeout_min`), `asking_since` und der offene Aufruf fallen weg. Alles in einer
 * Transaktion, sonst ginge bei einem Abbruch dazwischen die Zeit verloren oder zählte doppelt.
 */
export function endAsking(deps: Pick<EngineDeps, 'db' | 'now'>, run: string): void {
  const key = `${ASKED_MS_PREFIX}${run}`;
  deps.db.exec('BEGIN IMMEDIATE');
  try {
    const since = getRun(deps.db, run)?.asking_since ?? null;
    if (since !== null) {
      const before = Number(kvGet(deps.db, key) ?? 0);
      const waited = Math.max(0, deps.now().getTime() - Date.parse(since));
      kvSet(deps.db, key, String((Number.isFinite(before) && before > 0 ? before : 0) + waited));
    }
    updateRun(deps.db, run, { asking_since: null });
    kvDelete(deps.db, `${ASK_CALL_PREFIX}${run}`);
    deps.db.exec('COMMIT');
  } catch (error) {
    deps.db.exec('ROLLBACK');
    throw error;
  }
}

/** Hängen am Run `run` Fragen (`backstube.ask.run`)? */
const hasQuestions = (s: BacklogSnapshot, run: string): boolean =>
  [...s.issues.values()].some(({ data }) => isDecision(data) && askOf(data)?.run === run);

/** Die IDs aus `ask_call:<run>`, in Feldreihenfolge; ein fehlender oder unlesbarer Wert zählt als keiner. */
export function openCallIds(db: DatabaseSync, run: string): unknown[] {
  try {
    const ids: unknown = JSON.parse(kvGet(db, `${ASK_CALL_PREFIX}${run}`) ?? '[]');
    return Array.isArray(ids) ? ids : [];
  } catch {
    return [];
  }
}

/** Die Fragen des offenen Aufrufs von `run` aus `ask_call:<run>`, in Feldreihenfolge. */
function openCall(deps: Pick<EngineDeps, 'db'>, s: BacklogSnapshot, run: string) {
  return openCallIds(deps.db, run).flatMap((id) => {
    const issue = typeof id === 'string' ? s.issues.get(id)?.data : undefined;
    const ask = issue !== undefined && isDecision(issue) ? askOf(issue) : undefined;
    return issue === undefined || ask === undefined ? [] : [{ issue, field: ask.field }];
  });
}

const UNANSWERED: readonly string[] = ['rejected', 'cancelled'];

/**
 * Die Fragen des offenen Aufrufs von `run` mit ihrem Ausgang für Antwort und Fortsetzungs-Prompt;
 * frühere Aufrufe desselben Runs sind schon beantwortet. `reason` einer Frage auf `rejected` oder
 * `cancelled` ist der Text ihres jüngsten Übergangs dorthin.
 */
export async function askedQuestions(
  deps: Pick<EngineDeps, 'cfg' | 'db'> & WriteDeps,
  run: string,
): Promise<AskedQuestion[]> {
  const ctx = await deps.as('backstube');
  const { snapshot } = await openSnapshot(ctx);
  return Promise.all(
    openCall(deps, snapshot, run).map(async ({ issue, field }) => {
      const reason = UNANSWERED.includes(issue.state)
        ? (await listIssueComments(ctx, issue.id))
            .findLast((c) => c.kind === 'transition' && c.to === issue.state)
            ?.body.trim()
        : undefined;
      const { answer } = issue;
      return {
        id: issue.id,
        field,
        title: issue.title,
        decision: issue.decision ?? { options: [] },
        state: issue.state,
        ...(answer === undefined ? {} : { answer }),
        ...(reason ? { reason } : {}),
        byTriage: deps.cfg.triage !== null && answer?.by === deps.cfg.triage,
      };
    }),
  );
}

export type ResumeFallback =
  | 'run_missing'
  | 'no_session'
  | 'cwd_missing'
  | 'call_missing'
  | 'cwd_changed';

/**
 * Nimmt der Start der Phase `phase` eine geparkte Session wieder auf (`rueckfragen.md §2.5`, §2.7)?
 * `backstube.session` nennt den vorigen Run: steht er auf `parked` in derselben Phase, mit
 * `acp_session`, bestehendem `cwd` und offenem Aufruf oder einem Veto in `resume_vetoes:<issue>`,
 * dann ja (`from` mit den Antworten des Aufrufs und den Vetos). Ohne beides gäbe es nichts für den
 * Prompt: Rückfall `call_missing`, die Antworten liest der Worker dann aus dem Backlog. Fehlt die
 * Zeile des Runs, hängen an ihm aber Fragen, ging die `state.db` verloren: Rückfall `run_missing`.
 * Vor `prepare` zu rufen, denn das legt ein fehlendes `cwd` neu an; ob `prepare` dasselbe liefert,
 * prüft der Start danach (`cwd_changed`).
 */
export async function resumeOf(
  deps: Pick<EngineDeps, 'db' | 'cfg'> & WriteDeps,
  issue: Issue,
  phase: string,
): Promise<
  | { from: RunRow; answers: AskedQuestion[]; vetoes: VetoNote[] }
  | { fallback: ResumeFallback }
  | undefined
> {
  const previous = backstubeView(issue).session;
  if (previous === undefined) return undefined;
  const from = getRun(deps.db, previous);
  if (from === undefined) {
    const { snapshot } = await openSnapshot(await deps.as('backstube'));
    return hasQuestions(snapshot, previous) ? { fallback: 'run_missing' } : undefined;
  }
  if (from.status !== 'parked' || from.phase !== phase) return undefined;
  if (from.acp_session === null) return { fallback: 'no_session' };
  if (!(await isDirectory(from.cwd))) return { fallback: 'cwd_missing' };
  const answers = await askedQuestions(deps, from.id);
  const vetoes = await vetoNotes(deps, issue.id);
  if (answers.length === 0 && vetoes.length === 0) return { fallback: 'call_missing' };
  return { from, answers, vetoes };
}

/** `kv`-Schlüssel der vetierten Entscheidungen bis zur Fortsetzung des Issues (`rueckfragen.md §2.7`). */
export const resumeVetoesKey = (issue: string): string => `resume_vetoes:${issue}`;

/** Ein Eintrag aus `resume_vetoes:<issue>`, wie er gespeichert steht, ungeprüft. */
type StoredVeto = { id?: unknown; old?: unknown } | null;

/** Die Einträge aus `resume_vetoes:<issue>`; ein fehlender oder unlesbarer Wert zählt als keiner. */
function storedVetoes(db: DatabaseSync, issue: string): StoredVeto[] {
  try {
    const entries: unknown = JSON.parse(kvGet(db, resumeVetoesKey(issue)) ?? '[]');
    return Array.isArray(entries) ? entries : [];
  } catch {
    return [];
  }
}

/** Hängt das Veto der Entscheidung `id` an `resume_vetoes:<issue>` an, jede Entscheidung nur einmal. */
export function addResumeVeto(
  db: DatabaseSync,
  issue: string,
  veto: { id: string; old: string },
): void {
  const entries = storedVetoes(db, issue);
  if (entries.some((e) => e?.id === veto.id)) return;
  kvSet(db, resumeVetoesKey(issue), JSON.stringify([...entries, veto]));
}

/**
 * Die Vetos aus `resume_vetoes:<issue>` (`[{id, old}]`) für den Fortsetzungs-Prompt: Titel der
 * Entscheidung, altes Label, neues aus ihrer Antwort, deren Begründung als Notiz. Einträge ohne
 * Antwort fallen weg, ein unlesbarer Wert zählt als keiner.
 */
export async function vetoNotes(
  deps: Pick<EngineDeps, 'db'> & WriteDeps,
  issue: string,
): Promise<VetoNote[]> {
  const entries = storedVetoes(deps.db, issue);
  if (entries.length === 0) return [];
  const { snapshot } = await openSnapshot(await deps.as('backstube'));
  return entries.flatMap((e) => {
    if (typeof e?.id !== 'string' || typeof e.old !== 'string') return [];
    const decision = snapshot.issues.get(e.id)?.data;
    const answer = decision?.answer;
    if (decision === undefined || answer === undefined) return [];
    return [
      {
        question: decision.title,
        old: e.old,
        label: answerLabel(decision, answer),
        ...(answer.reason ? { note: answer.reason } : {}),
      },
    ];
  });
}
