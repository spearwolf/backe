/**
 * Die Triage im Executor (`backstube.md §2.10.3`): Session für ein Bündel starten, Zähler der
 * Fehlversuche führen, übrige Fragen an den Menschen geben und Vetos buchen. Wie `split.ts` kennt
 * das Modul `EngineDeps` nur als Typ; die Runtime bekommt es vom Executor.
 */
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { BackeError } from '../core/errors.ts';
import type { Issue } from '../core/schemas.ts';
import { isSettled } from '../core/state.ts';
import type { Operation } from '../ops/operation.ts';
import { listIssueComments } from '../services/comments.ts';
import { bodyEdit } from '../services/issues.ts';
import { openSnapshot } from '../services/read.ts';
import type { Action } from './actions.ts';
import { askOf } from './ask.ts';
import {
  questionMootText,
  triageFallbackComment,
  triageGoneComment,
  vetoFollowUpText,
} from './backlog-texts.ts';
import { editProps, type Props, writeBackstube } from './backlog-writes.ts';
import type { LoopConfig } from './config.ts';
import {
  getRun,
  insertRun,
  kvDelete,
  kvGet,
  kvSet,
  listRuns,
  type RunRow,
  updateRun,
} from './db/tables.ts';
import { vetoedLabel } from './decision-read.ts';
import { m } from './execute.messages.ts';
import type { EngineDeps } from './execute.ts';
import { backstubeView } from './issue-view.ts';
import { Skipped } from './journal.ts';
import { addResumeVeto, openCallIds, parkRun } from './park.ts';
import { triagePrompt } from './prompt.ts';
import { latestRun } from './rules/shared.ts';
import {
  askedBy,
  isOpenVeto,
  isReopened,
  isWorkerQuestion,
  mustWaitOn,
  openAtTriage,
  TRIAGE_PHASE,
} from './rules/triage.ts';
import type { HarnessRuntime, SessionMode } from './runtime/types.ts';
import { AUTO_MODE, sessionParts } from './session.ts';
import { goalSprintOf, TRIAGE_ATTEMPTS_PREFIX } from './snapshot.ts';
import { isDirectory } from './workdirs.ts';

const attemptsKey = (question: string): string => `${TRIAGE_ATTEMPTS_PREFIX}${question}`;

/** Neuer Stand von `triage_attempts:<frage>`; 0 entfernt den Schlüssel. */
export function setTriageAttempts(db: DatabaseSync, question: string, attempts: number): void {
  if (attempts > 0) kvSet(db, attemptsKey(question), String(attempts));
  else kvDelete(db, attemptsKey(question));
}

/** Schreibende Rechte der Allowlist; die Triage liest nur (`backstube.md §2.10.3`). */
const WRITES = ['edit', 'delete', 'move'];

/**
 * Lese-Vorgabe der Triage, wenn der Harness keine eigene Allowlist hat: lesen und suchen überall,
 * lesendes git (den Rest sperrt im Modus `repo` die Sperrliste), Writes nur über MCP.
 */
const TRIAGE_ALLOW = ['read', 'search', 'think', 'fetch', 'execute:git *', 'mcp:*'];

/**
 * Die Allowlist der Triage: aus `*` die Lese-Vorgabe, sonst die eigene Liste des Harness ohne
 * schreibende Rechte. Sie arbeitet im Verzeichnis des Workers, der auf ihre Antwort wartet.
 */
function triageAllow(allow: readonly string[]): string[] {
  return allow.includes('*') ? [...TRIAGE_ALLOW] : allow.filter((kind) => !WRITES.includes(kind));
}

/**
 * Arbeitsverzeichnis der Triage: das des fragenden Issues aus seinem jüngsten Run, solange es
 * steht, im Modus `repo` (git nur lesend); sonst ein Scratch-Verzeichnis je erster Frage.
 */
async function triageDir(
  deps: EngineDeps,
  a: Extract<Action, { kind: 'start_triage' }>,
): Promise<{ cwd: string; mode: SessionMode }> {
  const asker = a.askedBy;
  const runs = asker === undefined ? [] : listRuns(deps.db, { issues: [asker] });
  const last = asker === undefined ? undefined : latestRun(runs, asker);
  if (last !== undefined && (await isDirectory(last.cwd))) return { cwd: last.cwd, mode: 'repo' };
  const cwd = join(deps.paths.scratch, a.issue);
  await mkdir(cwd, { recursive: true });
  return { cwd, mode: 'scratch' };
}

/** Harness der Triage: `triage_harness`, sonst der globale `harness` (`backstube.md §2.10.3`). */
export function triageHarness(cfg: LoopConfig): string {
  return cfg.triage_harness ?? cfg.harness;
}

/**
 * Regel 3.5: Run anlegen, Session mit dem Start-Prompt aus `backstube.md §2.10.3` starten, Handle
 * eintragen. Der Prompt nennt die Fragen des Bündels, die noch offen sind; ist die erste nicht
 * mehr offen, startet nichts, und der nächste Tick plant neu. Ein gescheiterter Start ist ein
 * Fehlversuch des Bündels.
 */
export async function startTriage(
  a: Extract<Action, { kind: 'start_triage' }>,
  deps: EngineDeps,
  runtime: HarnessRuntime,
): Promise<{ run: string; handle: string } | Skipped> {
  const slot = deps.cfg.triage as string;
  const backstube = await deps.as('backstube');
  const { snapshot } = await openSnapshot(backstube);
  const open = a.questions.filter((id) => {
    const q = snapshot.issues.get(id)?.data;
    return q !== undefined && openAtTriage(q, deps.cfg);
  });
  if (!open.includes(a.issue)) return new Skipped('question_settled');
  // Maßgeblich ist der Auftrag des fragenden Issues, ohne es der der ersten Frage (§2.10.3).
  const sprint = goalSprintOf(backstube, deps.db, snapshot, a.askedBy ?? a.issue);
  const { cwd, mode } = await triageDir(deps, a);
  const harness = triageHarness(deps.cfg);
  const model = deps.cfg.harnesses[harness]?.model;
  const stamp = deps.now().toISOString();
  const run = insertRun(deps.db, {
    issue_id: a.issue,
    phase: TRIAGE_PHASE,
    slot,
    harness,
    cwd,
    handle: null,
    status: 'running',
    started_at: stamp,
    heartbeat_at: stamp,
  });
  let handle: string;
  try {
    const parts = await sessionParts({
      cfg: deps.cfg,
      backe: deps.backe,
      slot,
      issue: a.issue,
      phase: TRIAGE_PHASE,
      harness,
      cwd,
      mode,
    });
    handle = await runtime.spawn({
      run: run.id,
      issue: a.issue,
      phase: TRIAGE_PHASE,
      slot,
      harness,
      ...(model === undefined ? {} : { model }),
      prompt: triagePrompt({
        questions: open,
        askedBy: a.askedBy,
        human: deps.cfg.human,
        ...(sprint === undefined ? {} : { sprint }),
      }),
      cwd,
      mode,
      addDirs: [],
      ...parts,
      allow: triageAllow(parts.allow),
      // Im Modus `auto` gäbe es keine Anfrage, an der die Allowlist ein Schreiben ablehnen könnte.
      ...(deps.cfg.harnesses[harness]?.mode === AUTO_MODE ? { permissionMode: 'default' } : {}),
    });
  } catch (error) {
    updateRun(deps.db, run.id, { status: 'failed', ended_at: deps.now().toISOString() });
    const before = Number(kvGet(deps.db, attemptsKey(a.issue)) ?? 0) || 0;
    setTriageAttempts(deps.db, a.issue, before + 1);
    const reason = error instanceof Error ? error.message : String(error);
    throw new BackeError('unexpected', m.spawnFailed(run.id, reason));
  }
  updateRun(deps.db, run.id, { handle });
  return { run: run.id, handle };
}

/**
 * Die Frage geht an den Menschen: Assignee `human`, `backstube.route: escalated`, dazu `extra`
 * (`backstube.md §2.10.3`); der Typ bleibt (rueckfragen.md §2.11.4).
 */
function toHuman(q: Issue, human: string, extra: Props = {}): Operation[] {
  return [
    ...editProps(q, { 'backstube.route': 'escalated', ...extra }),
    ...(q.assignee === human
      ? []
      : [
          {
            op: 'issue.edit' as const,
            id: q.id as string,
            set: { assignee: { from: q.assignee ?? null, to: human } },
          },
        ]),
  ];
}

/**
 * Regel 2.13 nach `limits.attempts` Fehlversuchen: Jede Frage des Bündels, die noch offen an der
 * Triage steht, geht unverändert an den Menschen, mit dem Grund als Kommentar. Danach fällt der
 * Zähler weg.
 */
export async function escalateTriage(
  a: Extract<Action, { kind: 'escalate_triage' }>,
  deps: EngineDeps,
): Promise<{ escalated: string[] }> {
  let escalated: string[] = [];
  await writeBackstube(deps, (s) => {
    escalated = a.questions.filter((id) => {
      const q = s.issues.get(id)?.data;
      return q !== undefined && openAtTriage(q, deps.cfg);
    });
    return escalated.flatMap((id) => [
      ...toHuman(s.issues.get(id)?.data as Issue, deps.cfg.human),
      { op: 'comment.add' as const, id, body: triageFallbackComment(a.attempts) },
    ]);
  });
  setTriageAttempts(deps.db, a.issue, 0);
  return { escalated };
}

/**
 * Regel 2.13 für eine Frage, die keine Triage nimmt (`orphanQuestions`): erledigtes Arbeits-Issue →
 * `cancelled` mit Begründung; sonst unverändert an den Menschen, mit dem Grund als Kommentar. Nimmt
 * die Triage die Frage inzwischen doch, schreibt sie nichts.
 */
export async function orphanQuestion(
  a: Extract<Action, { kind: 'orphan_question' }>,
  deps: EngineDeps,
): Promise<undefined | Skipped> {
  let wrote = false;
  await writeBackstube(deps, (s) => {
    const q = s.issues.get(a.issue)?.data;
    if (q === undefined || !isWorkerQuestion(q, deps.cfg.human)) return [];
    const by = askedBy(q) as string;
    const work = s.issues.get(by)?.data;
    if (a.to === 'cancelled') {
      if (work === undefined || !isSettled(work.state)) return [];
      wrote = true;
      return [
        {
          op: 'issue.move',
          id: a.issue,
          from: q.state,
          to: 'cancelled',
          reason: questionMootText(by),
        },
      ];
    }
    if (openAtTriage(q, deps.cfg)) return [];
    wrote = true;
    return [
      ...toHuman(q, deps.cfg.human),
      { op: 'comment.add', id: a.issue, body: triageGoneComment(q.assignee ?? undefined) },
    ];
  });
  return wrote ? undefined : new Skipped('not_orphaned');
}

/**
 * Regel 2.10, das Veto in einem Batch (`backstube.md §2.10.3`, rueckfragen.md §2.11.4):
 * `backstube.vetoed: true`, die Frage geht an den Menschen. Die verworfene Antwort hat der `reopen`
 * schon in den Transition-Kommentar gelegt (rueckfragen.md §2.11.2); ihr Label steht als `vetoed`
 * im Ergebnis. Ein noch nicht erledigtes Arbeits-Issue geht zurück auf `blocked` mit der
 * Entscheidung in `blocked_by`; läuft dort gerade eine Phase, steht sie danach auf `waiting`. Ein
 * schon erledigtes Arbeits-Issue nennt die Entscheidung im Body als »Nacharbeit nach Veto«. Passen
 * Route und State inzwischen wieder zusammen, ist nichts zu tun. Nach dem Batch kommt die Session
 * des Arbeits-Issues dran (`resumeAfterVeto`); `runtimeOf` liefert die Runtime eines Runs.
 */
export async function bookVeto(
  a: Extract<Action, { kind: 'veto' }>,
  deps: EngineDeps,
  runtimeOf: (run: RunRow) => HarnessRuntime,
): Promise<{ vetoed?: string; parked?: string; noted?: true } | Skipped> {
  let booked: Issue | undefined;
  let work: Issue | undefined;
  await writeBackstube(deps, (s) => {
    const stored = s.issues.get(a.issue);
    const q = stored?.data;
    if (q === undefined || stored === undefined) return [];
    const reopened = isReopened(q);
    const by = askedBy(q);
    work = by === undefined ? undefined : s.issues.get(by)?.data;
    const ops: Operation[] = reopened
      ? toHuman(q, deps.cfg.human, { 'backstube.vetoed': true })
      : [];
    if (work !== undefined && reopened && isSettled(work.state)) {
      const to = `${stored.body.trimEnd()}\n\n${vetoFollowUpText(by as string)}\n`;
      ops.push({ op: 'issue.edit', id: a.issue, body: bodyEdit(stored.body, to) });
    }
    // Wieder gebucht oder aus `on_hold` fortgesetzt: Das fragende Issue wartet auf die Entscheidung.
    const open = reopened || isOpenVeto(q);
    if (work !== undefined && open && mustWaitOn(work, a.issue)) ops.push(...waitOn(work, a.issue));
    booked = ops.length > 0 ? q : undefined;
    return ops;
  });
  if (booked === undefined) return new Skipped('no_veto');
  const comments = await listIssueComments(await deps.as('backstube'), a.issue);
  const label = vetoedLabel(booked, comments);
  // Ein Veto gegen `invalid` hat keine Antwort verworfen; die Session bekam live »Not answered: …«.
  // Fehlt sonst das alte Label, weil die Frage seither noch einmal bewegt wurde, merkt es nichts.
  const old = booked.props?.['backstube.route'] === 'invalid' ? NOT_ANSWERED : label;
  const session =
    work === undefined || old === undefined
      ? {}
      : await resumeAfterVeto(deps, runtimeOf, work, booked, old);
  return { ...(label === undefined ? {} : { vetoed: label }), ...session };
}

/** Altes Label eines Vetos gegen `invalid` im Fortsetzungs-Prompt (rueckfragen.md §2.7). */
const NOT_ANSWERED = 'not answered';

/** Phasen-Status, in denen die Session des Arbeits-Issues lebt. */
const LIVE: readonly unknown[] = ['running', 'asking'];

/**
 * Ist `run` die Session, die `asked` gestartet hat, oder eine ihrer Fortsetzungen? Folgt der Kette
 * `resumed_from` bis zu ihrem Anfang.
 */
function continues(deps: EngineDeps, run: RunRow, asked: string): boolean {
  const seen = new Set<string>();
  for (let r: RunRow | undefined = run; r !== undefined && !seen.has(r.id); ) {
    if (r.id === asked) return true;
    seen.add(r.id);
    r = r.resumed_from === null ? undefined : getRun(deps.db, r.resumed_from);
  }
  return false;
}

/**
 * Veto mit Fortsetzung (rueckfragen.md §2.7): Ist die Session, die `backstube.session` des
 * Arbeits-Issues `work` (Stand vor dem Batch) nennt, die Session, die die vetierte Frage `question`
 * gestellt hat (`backstube.ask.run`), oder eine ihrer Fortsetzungen, und lebt sie noch, parkt sie
 * wie in §2.5, statt dass Regel 2.2 sie beendet (`parked`); steht sie schon auf `parked`, bleibt
 * sie es. In beiden Fällen kommt das Veto mit dem alten Label `old` nach `resume_vetoes:<work>` und
 * damit in den Fortsetzungs-Prompt (`noted`). Nichts bekommen: ein erledigtes Arbeits-Issue, eine
 * Frage ohne `backstube.ask`, eine andere Session (etwa ein frischer Run der nächsten Phase), eine
 * andere Phase und ein beendeter oder toter Run; dort startet die Phase wie bisher neu. Ebenso
 * nichts, solange die Frage im offenen Aufruf des Runs (`ask_call:<run>`) steht. Ein
 * angehaltenes Issue parkt sie nicht: Regel 2.1 steht im selben Tick vor Regel 2.10 und hat dessen
 * Session schon geparkt oder beendet.
 */
async function resumeAfterVeto(
  deps: EngineDeps,
  runtimeOf: (run: RunRow) => HarnessRuntime,
  work: Issue,
  question: Issue,
  old: string,
): Promise<{ parked?: string; noted?: true }> {
  const asked = askOf(question)?.run;
  if (isSettled(work.state) || asked === undefined) return {};
  const view = backstubeView(work);
  const run = view.session === undefined ? undefined : getRun(deps.db, view.session);
  // Ohne `backstube.phase` steht das Issue auf der ersten Phase; erst ein Wechsel setzt sie
  // (wie Regel 2.1).
  const moved = view.phase !== undefined && view.phase !== run?.phase;
  if (run === undefined || moved || !continues(deps, run, asked)) return {};
  // Noch im offenen Aufruf: Die Session hat die alte Antwort nie bekommen, die Antwort im Fenster
  // bzw. der Fortsetzungs-Prompt trägt die neue, und bis dahin hält `blocked_by` die Session.
  if (openCallIds(deps.db, run.id).includes(question.id)) return {};
  let parked: string | undefined;
  if (run.status === 'running') {
    if (work.state === 'on_hold' || !LIVE.includes(view.status) || run.handle === null) return {};
    const runtime = runtimeOf(run);
    if (!(await runtime.alive(run.handle))) return {};
    await runtime.park(run.handle);
    await parkRun(deps, { issue: work.id, run: run.id });
    parked = run.id;
  } else if (run.status !== 'parked') return {};
  addResumeVeto(deps.db, work.id, { id: question.id, old });
  return { ...(parked === undefined ? {} : { parked }), noted: true };
}

/**
 * Das fragende Issue wartet auf die Entscheidung `id`; eine laufende oder fragende Phase steht
 * danach auf `waiting`.
 */
function waitOn(work: Issue, id: string): Operation[] {
  if (work.state === 'blocked')
    return [{ op: 'issue.edit', id: work.id, add: { blocked_by: [id] } }];
  return [
    ...(LIVE.includes(backstubeView(work).status)
      ? editProps(work, { 'backstube.status': 'waiting' })
      : []),
    { op: 'issue.move', id: work.id, from: work.state, to: 'blocked', blocked_by: [id] },
  ];
}
