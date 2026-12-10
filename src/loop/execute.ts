/**
 * Der Executor (`backstube.md §2.9.3` Punkt 4): führt eine geplante Aktion zwischen zwei
 * Journal-Einträgen aus (§2.9.2). Ins Backlog schreibt er nur über den Service-Layer, als
 * `backstube`; einzig der Claim läuft als Slot. Wer welche Property schreibt, regelt §2.4.
 *
 * Reihenfolge bei Abstürzen: Eine Run-Zeile schließt vor dem Backlog-Write, der den Fehlversuch
 * bucht. Bricht es dazwischen ab, bucht der nächste Tick ihn nicht doppelt (Regel 2.3 sieht keinen
 * laufenden Run mehr, Regel 2.2 keinen offenen).
 */

import type { ResolvedContext } from '../context/resolve.ts';
import { BackeError } from '../core/errors.ts';
import { parseRepoRef } from '../core/names.ts';
import type { Issue } from '../core/schemas.ts';
import { isSettled } from '../core/state.ts';
import type { Operation, OpOf } from '../ops/operation.ts';
import { type ClaimDeps, type ClaimOptions, claimIssue, nextClaim } from '../services/claim.ts';
import { listIssues, listIssuesIn } from '../services/issue-list.ts';
import type { NextQuery } from '../services/next.ts';
import { openSnapshot } from '../services/read.ts';
import { locateRepo, noLocalPath } from '../services/repo-local.ts';
import type { Action, Expect, RuleId } from './actions.ts';
import { approvalGate, specifyInBranch } from './approval.ts';
import { acceptContent, resumePrompt } from './ask.ts';
import { backlogLineOf } from './backlog-line.ts';
import {
  approvalCommitErrorText,
  closePartStoppedText,
  escalationBody,
  escalationComment,
  escalationHeldText,
  escalationOptions,
  escalationTitle,
  freshBaseErrorText,
  holdText,
  integrateErrorText,
  integrateOverwrittenText,
  integrateWithoutWorktreeText,
  mergeWithoutRepoText,
  orderReportComment,
  phaseResetComment,
} from './backlog-texts.ts';
import {
  checkExpect,
  editProps,
  hold,
  issueIn,
  type Props,
  readIssue,
  type Target,
  writeBackstube,
  writeIssue,
  writeProps,
} from './backlog-writes.ts';
import { planGateActive } from './choices.ts';
import { closeBlocker, closeOps, closeParts } from './close-batch.ts';
import type { WorkflowDef } from './config.ts';
import {
  getRun,
  insertFailure,
  insertMergeJob,
  insertRun,
  kvDelete,
  kvDeletePrefix,
  kvGet,
  kvSet,
  LIVE_ORDER,
  listFailures,
  listMergeJobs,
  listOrders,
  listRuns,
  type MergeJobRow,
  type OrderRow,
  type RunRow,
  type RunStatus,
  setFailureFeedback,
  setOrderState,
  updateMergeJob,
  updateRun,
} from './db/tables.ts';
import { isDecision } from './decision-read.ts';
import { m } from './execute.messages.ts';
import { harnessFailed } from './harness-brake.ts';
import { type JournalEntry, journalEvent, journaled, journalFailed, Skipped } from './journal.ts';
import { conflictFingerprint } from './merge/fingerprint.ts';
import {
  attached,
  feedbackName,
  integrateHeadKey,
  integrateReturnKey,
  mergeFreshBase,
  SHORT_SHA,
  syncIntegrate,
} from './merge/integrate.ts';
import { errorLine, type JobPoint, runMergeJob } from './merge/runner.ts';
import { m as notifyText } from './notify.messages.ts';
import type { Notice, Notifier } from './notify.ts';
import { buildOrderReport, type OrderReport } from './order-end.ts';
import {
  askedQuestions,
  endAsking,
  parkRun,
  type ResumeFallback,
  resumeOf,
  resumeVetoesKey,
} from './park.ts';
import type { LoopPaths } from './paths.ts';
import { phaseTransitions, startPrompt } from './prompt.ts';
import { checkProposal } from './proposal.ts';
import type { ReaperMemory } from './reaper.ts';
import { cloneRepoOf, repoModeBusy, startFlags } from './rules/shared.ts';
import type { HarnessRuntime } from './runtime/types.ts';
import { type BackeLaunch, sessionParts } from './session.ts';
import {
  ASK_CALL_PREFIX,
  ASK_SEEN_PREFIX,
  buildSnapshot,
  FAILURE_ESCALATED_PREFIX,
  goalSprintOf,
  orderScope,
  parseAskSeen,
  type SnapshotDeps,
  STUCK_SEEN_PREFIX,
} from './snapshot.ts';
import { awaitPartsOps, hasManifest, inDocsLoop, isPaused, runSplit, SPLIT_FILE } from './split.ts';
import {
  bookVeto,
  escalateTriage,
  orphanQuestion,
  setTriageAttempts,
  startTriage,
  triageHarness,
} from './triage.ts';
import { issueBranch, type Prepared, type Workdirs } from './workdirs.ts';
import {
  backstubeView,
  CLOSE_PHASE,
  type Hold,
  type HoldReason,
  INTEGRATE_PHASE,
  mainRepoRef,
  resolveStart,
  type StartPlan,
} from './workflows.ts';

/**
 * Stellen, an denen ein Test einen Absturz simuliert: nach dem Push eines Claims (`claimed`), nach
 * der Run-Zeile vor dem Backlog-Write (`run_inserted`), nach dem Backlog-Write vor `spawn`
 * (`props_written`).
 */
export type CrashPoint = 'claimed' | 'run_inserted' | 'props_written' | 'sprint_closed';

/**
 * Die Merge-Jobs, die diese Engine im Hintergrund ausführt (Regel 3.3): je Job der Abbruch und das
 * Ende seines Strangs. Ihre IDs stehen zugleich in `activeJobs`.
 */
export type BackgroundJobs = {
  running: Map<number, { abort: AbortController; done: Promise<void> }>;
  /** Wird nach dem regulären Ende jedes Jobs gerufen, etwa der Weckruf der Schleife. */
  ended: Set<() => void>;
};

export function backgroundJobs(): BackgroundJobs {
  return { running: new Map(), ended: new Set() };
}

export type EngineDeps = SnapshotDeps & {
  paths: LoopPaths;
  workdirs: Workdirs;
  /** Gedächtnis des Reapers für die Lebenszeit dieser Engine. */
  reaper: ReaperMemory;
  workflows: Map<string, WorkflowDef>;
  now(): Date;
  tick: number;
  jobs: BackgroundJobs;
  /**
   * Testhaken: wirft `crashPoint`, bricht die Aktion an `point` ab wie bei einem Absturz;
   * `jobPoint` greift in einen Merge-Job ein (`runMergeJob`).
   */
  hooks?: {
    crashPoint?: (a: Action, point: CrashPoint) => void;
    jobPoint?: (job: number, p: JobPoint) => void | Promise<void>;
  };
  /** Abhängigkeiten der Sync-Runden von Claim und Slot-Sync. */
  sync?: ClaimDeps;
  /** Meldungen an den Menschen (`backstube.md §2.3.4`); wirft nie. */
  notify: Notifier;
  /** Bericht eines Auftrags, der eben fertig wurde (`backstube.md §2.3.3`): `start` gibt ihn aus. */
  onReport?: (r: OrderReport) => void;
  /** Wie die Sessions `backe mcp` starten (`backstube.md §2.11.3`). */
  backe: BackeLaunch;
};

/**
 * Führt eine Aktion aus, mit `started` davor und `succeeded`, `skipped` oder `failed` danach. Ein
 * `BackeError` steht dann im Journal und hält die Schleife nicht an; alles andere wird geworfen.
 * Liefert, ob die Aktion ohne `BackeError` durchlief. `done` sammelt, was gewirkt hat: die Aktion
 * mit `succeeded` und nach einem Claim dessen Start, nicht aber eine übersprungene.
 */
export async function executeAction(
  a: Action,
  deps: EngineDeps,
  done: Action[] = [],
): Promise<boolean> {
  try {
    await perform(a, deps, done);
    return true;
  } catch (error) {
    if (!(error instanceof BackeError)) throw error;
    return false;
  }
}

function entryOf(a: Action, tick: number): JournalEntry {
  const entry: JournalEntry = { tick, action: a.kind, rule: a.rule, payload: a };
  if ('issue' in a) entry.issue_id = a.issue;
  // `step_events.run_id` verweist auf `runs`: `start_phase` legt seinen Run erst an und nennt ihn
  // im Ergebnis; die übrigen Aktionen tragen einen Run, den es schon gibt.
  if ('run' in a && a.run !== undefined) entry.run_id = a.run;
  return entry;
}

async function perform(a: Action, deps: EngineDeps, done: Action[]): Promise<void> {
  const entry = entryOf(a, deps.tick);
  const opts = { now: deps.now };
  if (a.kind !== 'claim') {
    const result = await journaled(deps.db, entry, () => effect(a, deps), opts);
    if (!(result instanceof Skipped)) done.push(a);
    return;
  }
  // Der Start nach dem Claim ist eine eigene Aktion mit eigenem Eintrag, im selben Tick.
  const claimed = await journaled(deps.db, entry, () => claim(a, deps), {
    ...opts,
    issueOf: (r) => (r instanceof Skipped ? undefined : r.issue),
  });
  if (claimed instanceof Skipped) return;
  done.push(a);
  if (claimed.next !== undefined) await perform(claimed.next, deps, done);
}

async function effect(a: Exclude<Action, { kind: 'claim' }>, deps: EngineDeps): Promise<unknown> {
  switch (a.kind) {
    case 'start_phase':
      return startPhase(a, a, deps);
    case 'restart':
      return startPhase({ ...a, resetAttempts: false, bumpRound: false, replaces: a.run }, a, deps);
    case 'kill':
      await runtimeFor(deps, harnessOf(deps, a.run)).kill(a.handle);
      return closeAndBook(deps, a, a.runStatus);
    case 'close_run':
      return closeAndBook(deps, a, a.runStatus);
    case 'book_crash':
      if (a.run !== undefined) closeRun(deps, a.run, 'failed');
      await writeProps(deps, a, {
        'backstube.attempts': a.attempts,
        'backstube.status': 'failed',
      });
      if (a.run !== undefined) await sessionFailed(deps, a.rule, a.run);
      return undefined;
    case 'stall':
      await runtimeFor(deps, harnessOf(deps, a.run)).kill(a.handle);
      closeRun(deps, a.run, 'stalled');
      await writeProps(deps, a, {
        'backstube.attempts': a.attempts,
        'backstube.status': 'stalled',
      });
      await tell(deps, async () => ({
        event: 'stalled',
        rule: a.rule,
        issue: a.issue,
        ...(a.order === undefined ? {} : { order: a.order }),
        text: notifyText.stalled(
          a.issue,
          await titleOrId(deps, a.issue),
          getRun(deps.db, a.run)?.phase ?? '',
        ),
      }));
      await sessionFailed(deps, a.rule, a.run);
      return undefined;
    case 'escalate':
      return escalate(a, deps);
    case 'announce_questions':
      return announceQuestions(a, deps);
    case 'forget_questions':
      kvDelete(deps.db, `${ASK_SEEN_PREFIX}${a.issue}`);
      return undefined;
    case 'start_integrate':
      return startIntegrate(a, deps);
    case 'resume':
      return a.answer === undefined ? resume(a, deps) : answerLive(a, a.answer, deps);
    case 'park':
      if (a.handle !== undefined) await runtimeFor(deps, harnessOf(deps, a.run)).park(a.handle);
      return parkRun(deps, a);
    case 'requeue_job':
      updateMergeJob(deps.db, a.job, { status: 'pending', step: null }, deps.now());
      return undefined;
    case 'start_job':
      return startJob(a, deps);
    case 'abort_job': {
      const running = deps.jobs.running.get(a.job);
      if (running === undefined) return new Skipped('not_running');
      running.abort.abort();
      return undefined;
    }
    case 'enqueue_merge':
      return enqueueMerge(a, deps);
    case 'split':
      return runSplit(a, deps);
    case 'reset_phase': {
      const reset = await resetPhase(deps, a);
      if (a.run !== undefined) closeReplaced(deps, a.run);
      return reset;
    }
    case 'hold': {
      const held = await hold(deps, a, a.reason);
      if (a.run !== undefined) closeReplaced(deps, a.run);
      return held;
    }
    case 'close_issue':
      return closeIssue(a, deps);
    case 'claim_close':
      return claimClose(a, deps);
    case 'finish_order':
      return finishOrder(a, deps);
    case 'order_stuck':
      return orderStuck(a, deps);
    case 'order_active':
      return orderActive(a, deps);
    case 'start_triage':
      return startTriage(a, deps, runtimeFor(deps, triageHarness(deps.cfg)));
    case 'end_triage':
      if (a.handle !== undefined) await runtimeFor(deps, harnessOf(deps, a.run)).kill(a.handle);
      closeRun(deps, a.run, a.runStatus);
      setTriageAttempts(deps.db, a.issue, a.attempts);
      if (a.runStatus === 'failed' || a.runStatus === 'stalled') {
        await sessionFailed(deps, a.rule, a.run);
      }
      return undefined;
    case 'escalate_triage':
      return escalateTriage(a, deps);
    case 'forget_triage':
      setTriageAttempts(deps.db, a.issue, 0);
      return undefined;
    case 'veto':
      return bookVeto(a, deps, (run) => runtimeFor(deps, run.harness));
    case 'orphan_question':
      return orphanQuestion(a, deps);
    default: {
      const unreachable: never = a;
      return unreachable;
    }
  }
}

// --- Backlog ----------------------------------------------------------------------------------

/** Grenze des Grundes einer Eskalation, für den Kommentar. */
function limitOf(deps: EngineDeps, reason: Extract<Action, { kind: 'escalate' }>['reason']) {
  const { limits } = deps.cfg;
  if (reason === 'attempts') return limits.attempts;
  return reason === 'review_rounds' ? limits.review_rounds : limits.integrate_rounds;
}

/**
 * Anhänge, auf die der Kommentar einer Eskalation an Zeile `failure` verweist: die
 * Feedback-Objekte früherer Runden und die Verify-Ausgabe des gescheiterten Jobs.
 */
function failureAttachments(deps: EngineDeps, issue: string, failure: number): string[] {
  const names = listFailures(deps.db, issue)
    .sort((x, y) => x.id - y.id)
    .flatMap((f) => (f.feedback === null ? [] : [f.feedback]));
  const row = listFailures(deps.db, issue).find((f) => f.id === failure);
  const log = listMergeJobs(deps.db).find((j) => j.id === row?.merge_job_id)?.log_ref;
  return [...new Set([...names, ...(log === null || log === undefined ? [] : [log])])];
}

/**
 * Eskalation nach `backstube.md §2.7.4`: Kommentar, Entscheidung an den Menschen, `blocked`. Bei
 * einer Zeile in `failures` (`integrate_rounds`, `repeated`, `oscillation`) nennt der Kommentar
 * Runde, Fingerprint und Anhänge, und nach dem Batch steht `failure_escalated:<id>` in `kv`:
 * Regel 2.4 eskaliert die Zeile nicht noch einmal, Regel 3.1 startet nach der Antwort ihre Runde.
 */
async function escalate(
  a: Extract<Action, { kind: 'escalate' }>,
  deps: EngineDeps,
): Promise<{ decision: string | undefined }> {
  const { human } = deps.cfg;
  const limit = limitOf(deps, a.reason);
  const attachments =
    a.failure === undefined ? undefined : failureAttachments(deps, a.issue, a.failure);
  let title = '';
  const refs = await writeIssue(deps, a, (issue) => {
    title = issue.title;
    const decision: OpOf<'issue.create'> = {
      op: 'issue.create',
      ref: '$e1',
      title: escalationTitle(a.issue),
      body: escalationBody(a.issue, a.reason),
      assignee: human,
      type: 'decision',
      decision: { options: escalationOptions(a.issue, a.reason), recommended: 'continue' },
    };
    if ((issue.projects ?? []).length > 0) decision.projects = issue.projects;
    if ((issue.sprints ?? []).length > 0) decision.sprints = issue.sprints;
    return [
      {
        op: 'comment.add',
        id: a.issue,
        body: escalationComment({
          issue: a.issue,
          reason: a.reason,
          count: a.count,
          limit,
          ...(a.fingerprint === undefined ? {} : { fingerprint: a.fingerprint }),
          ...(attachments === undefined ? {} : { attachments }),
        }),
      },
      decision,
      { op: 'issue.move', id: a.issue, from: issue.state, to: 'blocked', blocked_by: ['$e1'] },
    ];
  });
  // Nach dem Batch: Scheitert er, gilt die Zeile nicht als eskaliert.
  if (a.failure !== undefined) {
    kvSet(deps.db, `${FAILURE_ESCALATED_PREFIX}${a.failure}`, refs.$e1 ?? '');
  }
  await tell(deps, async () => ({
    event: 'escalated',
    rule: a.rule,
    issue: a.issue,
    ...(a.order === undefined ? {} : { order: a.order }),
    text: notifyText.escalated(a.issue, title, a.reason),
  }));
  return { decision: refs.$e1 };
}

/**
 * Regel 2.12 (`backstube.md §2.9.3`): `ask_seen` fortschreiben, dann (bei `notify`) `question`
 * melden, mit den Entscheidungen, die die letzte Meldung noch nicht abdeckte. `ask_seen` steht
 * auch, wenn die Meldung scheitert: Sie wird nicht wiederholt (§2.3.4).
 */
async function announceQuestions(
  a: Extract<Action, { kind: 'announce_questions' }>,
  deps: EngineDeps,
): Promise<undefined> {
  const key = `${ASK_SEEN_PREFIX}${a.issue}`;
  const earlier = parseAskSeen(kvGet(deps.db, key));
  kvSet(deps.db, key, JSON.stringify(a.decisions));
  if (!a.notify) return undefined;
  const fresh = a.decisions.filter((id) => !earlier.includes(id));
  await tell(deps, async () => ({
    event: 'question',
    rule: a.rule,
    issue: a.issue,
    ...(a.order === undefined ? {} : { order: a.order }),
    text: notifyText.question(a.issue, await titleOrId(deps, a.issue), fresh),
  }));
  return undefined;
}

/**
 * Der Titel für eine Meldung; lässt er sich nicht lesen, steht die ID da, denn jede Meldung geht
 * hinaus und steht im Journal (`backstube.md §2.3.4`).
 */
async function titleOrId(deps: EngineDeps, id: string): Promise<string> {
  try {
    return (await readIssue(deps, id)).title;
  } catch {
    return id;
  }
}

/** Meldet dem Menschen; was auch schiefgeht, die Aktion bleibt, wie sie ist (§2.3.4). */
async function tell(deps: EngineDeps, notice: () => Promise<Notice>): Promise<void> {
  try {
    await deps.notify(await notice());
  } catch {
    // Der Notifier journalt seine Fehler selbst; ein Wurf hält die Schleife nie auf.
  }
}

// --- Ende eines Auftrags ---------------------------------------------------------------------

/** Der Auftrag, solange er `active` oder `stuck` ist; sonst ist die Aktion überholt. */
function liveOrder(deps: EngineDeps, id: number): OrderRow | Skipped {
  const order = listOrders(deps.db, { state: [...LIVE_ORDER] }).find((o) => o.id === id);
  return order ?? new Skipped('order_ended');
}

/**
 * Regel 2.11, fertig (`backstube.md §2.3.3`): `sprint close` als `backstube` (idempotent), Bericht
 * aus der Arbeitskopie von `backstube`, dann in einer Transaktion Auftrag `done` und
 * `stuck_seen` weg, dann Kommentar (Issue-Auftrag), Meldung `done` und `onReport`. Bricht es vor
 * der Transaktion ab, plant der nächste Tick den Abschluss erneut; danach geht nichts doppelt hinaus.
 */
async function finishOrder(
  a: Extract<Action, { kind: 'finish_order' }>,
  deps: EngineDeps,
): Promise<{ report: OrderReport } | Skipped> {
  const order = liveOrder(deps, a.order);
  if (order instanceof Skipped) return order;
  const closing = order.kind === 'sprint' && order.close === 1;
  if (closing) {
    await writeBackstube(deps, (s) =>
      s.sprints.get(order.ref)?.data.closed === true
        ? []
        : [{ op: 'sprint.close', slug: order.ref }],
    );
  }
  deps.hooks?.crashPoint?.(a, 'sprint_closed');
  const { snapshot } = await openSnapshot(await deps.as('backstube'));
  const all = [...snapshot.issues.values()].map((x) => x.data);
  const scope = new Set(a.scope);
  const now = deps.now();
  const report = buildOrderReport({
    order,
    scope: all.filter((x) => scope.has(x.id as string)),
    questions: all.filter(isDecision),
    jobs: listMergeJobs(deps.db).filter((j) => scope.has(j.issue_id)),
    sprintClosed: snapshot.sprints.get(order.ref)?.data.closed === true && order.kind === 'sprint',
    now,
  });
  deps.db.exec('BEGIN IMMEDIATE');
  try {
    // Ein `stop` seit `liveOrder` gewinnt: kein Bericht, keine Meldung.
    if (!setOrderState(deps.db, order.id, 'done', now.toISOString(), LIVE_ORDER)) {
      deps.db.exec('ROLLBACK');
      return new Skipped('order_ended');
    }
    kvDelete(deps.db, `${STUCK_SEEN_PREFIX}${order.id}`);
    deps.db.exec('COMMIT');
  } catch (error) {
    deps.db.exec('ROLLBACK');
    throw error;
  }
  if (order.kind === 'issue') {
    try {
      await writeBackstube(deps, () => [
        { op: 'comment.add', id: order.ref, body: orderReportComment(report) },
      ]);
    } catch (error) {
      // Der Auftrag ist schon `done`; ein verlorener Kommentar hält ihn nicht offen.
      if (!(error instanceof BackeError)) throw error;
    }
  }
  await tell(deps, async () => ({
    event: 'done',
    rule: a.rule,
    order: order.id,
    text: notifyText.done(report),
  }));
  deps.onReport?.(report);
  return { report };
}

/** Regel 2.11, hängt: Auftrag `stuck`, `stuck_seen` auf die Menge, bei `notify` Meldung `stuck`. */
async function orderStuck(
  a: Extract<Action, { kind: 'order_stuck' }>,
  deps: EngineDeps,
): Promise<undefined | Skipped> {
  const order = liveOrder(deps, a.order);
  if (order instanceof Skipped) return order;
  if (!setOrderState(deps.db, order.id, 'stuck', undefined, LIVE_ORDER)) {
    return new Skipped('order_ended');
  }
  kvSet(deps.db, `${STUCK_SEEN_PREFIX}${order.id}`, JSON.stringify(a.seen));
  if (!a.notify) return undefined;
  await tell(deps, async () => ({
    event: 'stuck',
    rule: a.rule,
    order: order.id,
    text: notifyText.stuck(order, a.hanging),
  }));
  return undefined;
}

/** Regel 2.11: Ein Auftrag auf `stuck` läuft wieder; `stuck_seen` bleibt (`backstube.md §2.3.3`). */
function orderActive(
  a: Extract<Action, { kind: 'order_active' }>,
  deps: EngineDeps,
): undefined | Skipped {
  const order = liveOrder(deps, a.order);
  if (order instanceof Skipped) return order;
  if (!setOrderState(deps.db, order.id, 'active', undefined, LIVE_ORDER)) {
    return new Skipped('order_ended');
  }
  return undefined;
}

// --- integrate --------------------------------------------------------------------------------

/**
 * Regel 3.1: die `integrate`-Runde für die anstehende Zeile `a.failure` (`backstube.md §2.6.4`,
 * §2.7.1). Reihenfolge: Arbeitsverzeichnis (ein `Hold` hält das Issue an), Sync und Anhang
 * (`syncIntegrate`), dann ein Batch als `backstube` (`backstube.phase: integrate`,
 * `backstube.round + 1`, `backstube.attempts: 0`, State `in_progress`), dann `failures.feedback`
 * und der Start der Session wie bei jeder Phase.
 *
 * `failures.feedback` folgt dem Batch: Bräche es dazwischen ab, stünde die Zeile ohne `feedback`
 * und das Issue schon in Phase `integrate`; Regel 3.1 plant die Runde dann erneut, und dieser Lauf
 * findet ihren Anhang und setzt nur noch `feedback` und startet, ohne erneut zu mergen oder
 * `round` ein zweites Mal zu erhöhen. Umgekehrt bliebe das Issue in Phase `merge` ohne anstehende
 * Zeile, und Regel 3.1 stellte einen neuen Merge-Job ein, der als Wiederholung eskalierte.
 */
async function startIntegrate(
  a: Extract<Action, { kind: 'start_integrate' }>,
  deps: EngineDeps,
): Promise<(Started & { feedback: string }) | Exclude<StartResult, Started> | Skipped> {
  const issue = await readIssue(deps, a.issue);
  checkExpect(issue, a.expect);
  const rows = listFailures(deps.db, a.issue);
  const failure = rows.find((f) => f.id === a.failure);
  if (failure === undefined || failure.feedback !== null) return new Skipped('failure_changed');
  const start: Start = { ...a, resetAttempts: false, bumpRound: false };
  const view = backstubeView(issue);

  // Wiederaufnahme nach einem Abbruch zwischen Batch und `failures.feedback`.
  const resumed = feedbackName(rows, failure, view.round);
  if (view.phase === INTEGRATE_PHASE.name && attached(issue, resumed)) {
    setFailureFeedback(deps.db, failure.id, resumed);
    const r = await startPhase(start, a, deps);
    return 'run' in r ? { ...r, feedback: resumed } : r;
  }

  const workflow = deps.workflows.get(a.plan.workflow) as WorkflowDef;
  const prepared = await prepareCounted(deps, start, issue, workflow);
  if ('hold' in prepared) return hold(deps, a, holdText(prepared.hold));
  const ctx = await deps.as('backstube');
  const repo = prepared.repo === undefined ? undefined : await locateRepo(ctx, prepared.repo);
  if (workflow.cwd !== 'worktree' || repo?.defaultRef === undefined) {
    return hold(deps, a, integrateWithoutWorktreeText(a.plan.workflow));
  }
  const round = view.round + 1;
  const name = feedbackName(rows, failure, round);
  const synced = await counted(deps, a, integrateErrorsKey(failure.id), integrateErrorText, () =>
    syncIntegrate({ deps, issue, cwd: prepared.cwd, repo, failure, round, name }),
  );
  if ('held' in synced) return synced;
  if ('overwritten' in synced) {
    const branch = issueBranch(a.issue);
    return hold(deps, a, integrateOverwrittenText(branch, synced.target, synced.overwritten));
  }

  let after: Expect | undefined;
  await writeIssue(deps, a, (current) => {
    const now = backstubeView(current);
    after = {
      state: 'in_progress',
      ...(now.status === undefined ? {} : { status: now.status }),
      attempts: 0,
      round: now.round + 1,
    };
    return [
      ...editProps(current, {
        'backstube.phase': INTEGRATE_PHASE.name,
        'backstube.round': now.round + 1,
        'backstube.attempts': 0,
      }),
      ...(current.state === 'in_progress'
        ? []
        : [{ op: 'issue.move', id: a.issue, from: current.state, to: 'in_progress' } as const]),
    ];
  });
  setFailureFeedback(deps.db, failure.id, name);
  const expect = after === undefined ? {} : { expect: after };
  const r = await startPhase({ ...start, ...expect, prepared }, a, deps);
  return 'run' in r ? { ...r, feedback: name } : r;
}

/**
 * Fortsetzen (Regel 2.5); nach einer beantworteten Eskalation mit den Zählern im selben Batch, bei
 * `waiting` mit dem Entfernen von `backstube.status`, nach einer live beantworteten Rückfrage mit
 * `backstube.status: running`.
 */
async function resume(
  a: Extract<Action, { kind: 'resume' }>,
  deps: EngineDeps,
): Promise<undefined> {
  await writeIssue(deps, a, (issue) => {
    const resumeOp = { op: 'issue.resume', id: a.issue, from: issue.state } as OpOf<'issue.resume'>;
    const ops: Operation[] = [
      resumeOp,
      ...editProps(issue, {
        ...(a.resetAttempts ? { 'backstube.attempts': 0 } : {}),
        ...(a.resetRound ? { 'backstube.round': 0 } : {}),
        ...(a.clearWaiting ? { 'backstube.status': null } : {}),
        ...(a.answer === undefined ? {} : { 'backstube.status': 'running' }),
      }),
    ];
    if (a.hold === undefined) return ops;
    // `hold` (`backstube.md §2.7.4`): erst fortsetzen, damit `paused_from` der Arbeits-State bleibt.
    return [
      ...ops,
      {
        op: 'issue.move',
        id: a.issue,
        from: issue.paused_from ?? 'todo',
        to: 'on_hold',
        reason: escalationHeldText(a.hold),
      },
    ];
  });
  return undefined;
}

/**
 * Antwort im Live-Fenster (`rueckfragen.md §2.4`). Ist live nichts zu beantworten, weil die Session
 * keine offene Rückfrage mehr hat (`not_asking`) oder `ask_call:<run>` keine Fragen nennt
 * (`no_open_call`), parkt sie die Session sofort wie Regel `asking` (§2.5): Das Issue geht auf
 * `waiting`, und der nächste Start setzt fort oder fällt auf den frischen Start zurück. Sonst erst
 * der Batch mit `running`, dann die Antwort: Ein Write, den der Worker gleich danach schickt,
 * findet das Issue schon fortgesetzt. Nimmt die Runtime die Antwort nicht mehr an, ist die Session
 * eben geendet: `asking_since` bleibt, und Regel `asking` parkt den Run ohne Fehlversuch.
 */
async function answerLive(
  a: Extract<Action, { kind: 'resume' }>,
  live: { run: string; handle: string },
  deps: EngineDeps,
): Promise<{ answered: boolean } | { parked: 'not_asking' | 'no_open_call' }> {
  const runtime = runtimeFor(deps, harnessOf(deps, live.run));
  const questions = runtime.asking(live.handle) ? await askedQuestions(deps, live.run) : undefined;
  if (questions === undefined || questions.length === 0) {
    await runtime.park(live.handle);
    await parkRun(deps, {
      issue: a.issue,
      run: live.run,
      ...(a.expect ? { expect: a.expect } : {}),
    });
    return { parked: questions === undefined ? 'not_asking' : 'no_open_call' };
  }
  await resume(a, deps);
  if (!runtime.answer(live.handle, acceptContent(questions))) return { answered: false };
  endAsking(deps, live.run);
  return { answered: true };
}

/**
 * Gehört der Merge zur `close`-Runde (`backstube.md §2.5.5`, Schritt 2)? Ja, wenn der jüngste
 * Merge-Job des Issues ein Doku-Job ist, der nicht gemergt hat (`inDocsLoop`: der Weg über
 * `integrate` und das Review zurück in die Merge-Phase), oder wenn der jüngste Run außerhalb von `integrate` ein
 * `close`-Run ist (der erste Doku-Versuch). Nach einem Reopen trifft keins zu: Der Doku-Job der
 * Vorrunde steht auf `merged`, und die neue Arbeit ist jünger als der alte `close`-Run.
 */
function inCloseRound(
  runs: readonly RunRow[],
  jobs: readonly MergeJobRow[],
  issue: string,
): boolean {
  if (inDocsLoop(jobs, issue)) return true;
  for (let i = runs.length - 1; i >= 0; i--) {
    const phase = runs[i]?.phase;
    if (phase !== INTEGRATE_PHASE.name) return phase === CLOSE_PHASE.name;
  }
  return false;
}

async function enqueueMerge(
  a: Extract<Action, { kind: 'enqueue_merge' }>,
  deps: EngineDeps,
): Promise<{ job: number } | { held: string }> {
  const id = a.issue;
  const issue = await readIssue(deps, id);
  const ref = mainRepoRef(issue);
  if (ref === undefined) return hold(deps, a, mergeWithoutRepoText());
  // Das Ziel `sprint` ist nicht gebaut (`backstube.md §2.6.1`); gesetzt nach dem Start der Session,
  // bemerkt es erst dieser Schritt, und ohne ihn landete das Issue still im `default_ref`.
  if (issue.props?.['backstube.target'] === 'sprint') {
    return hold(deps, a, holdText({ code: 'target_sprint', detail: { issue: id } }));
  }
  // Ein Doku-Job (`backstube.md §2.5.5`, Schritt 2): vor dem Split (`split.json`) oder nach einer
  // `close`-Session. Sub-Issues allein machen keinen: Ein gewöhnliches Issue mit einem von Hand
  // angelegten Kind ist ein Issue-Job.
  const docs =
    hasManifest(issue) ||
    inCloseRound(listRuns(deps.db, { issues: [id] }), listMergeJobs(deps.db, { issues: [id] }), id);
  const job = insertMergeJob(
    deps.db,
    {
      issue_id: id,
      kind: docs ? 'docs' : 'issue',
      repo: parseRepoRef(ref).name,
      target: 'default',
      branch: `backstube/${id}`,
    },
    deps.now(),
  );
  return { job: job.id };
}

// --- Merge-Jobs -------------------------------------------------------------------------------

/**
 * Der Job, wenn er noch auf `pending` steht und hier kein Strang für ihn läuft; sonst ist die
 * Aktion überholt (`Skipped`), und der nächste Tick bewertet neu.
 */
function pendingJob(deps: EngineDeps, id: number): MergeJobRow | Skipped {
  const job = listMergeJobs(deps.db).find((j) => j.id === id);
  if (job === undefined || job.status !== 'pending' || deps.activeJobs.has(id)) {
    return new Skipped('job_changed');
  }
  return job;
}

/**
 * Startet einen Merge-Job im Hintergrund (`backstube.md §2.6.3`): `running` mit `started_at`, die
 * ID in `activeJobs`, dann `runMergeJob` ohne `await`; der Tick wartet nicht auf ihn. Steht das
 * Issue nicht mehr da wie geplant, startet nichts.
 */
async function startJob(
  a: Extract<Action, { kind: 'start_job' }>,
  deps: EngineDeps,
): Promise<{ job: number } | Skipped> {
  const job = pendingJob(deps, a.job);
  if (job instanceof Skipped) return job;
  checkExpect(await readIssue(deps, a.issue), a.expect);
  const stamp = deps.now().toISOString();
  updateMergeJob(deps.db, job.id, { status: 'running', step: null, started_at: stamp }, deps.now());
  launchJob(deps, { ...job, status: 'running', started_at: stamp });
  return { job: job.id };
}

/**
 * Der Strang eines Jobs. Sein Ende entfernt ihn aus `activeJobs` und `jobs.running` und ruft
 * `jobs.ended`. Wirft der Runner unerwartet, steht der Fehler im Journal (Regel 3.3), der Job geht
 * zurück auf `pending`, und nichts wird geweckt: Ein Job, der jedes Mal wirft, liefe sonst ohne
 * Pause im Kreis; er wartet bis zum nächsten regulären Tick. Den Fehler, der `limits.attempts` in
 * Folge erreicht, wirft der Runner nicht mehr, sondern hält das Issue an (`runMergeJob`). Kein
 * Fehler verlässt den Strang: Er liefe als unbehandelte Ablehnung ins Leere und beendete den
 * Prozess.
 */
function launchJob(deps: EngineDeps, job: MergeJobRow): void {
  const abort = new AbortController();
  deps.activeJobs.add(job.id);
  const done = (async () => {
    let regular = true;
    try {
      await runMergeJob(job, { ...deps, signal: abort.signal });
    } catch (error) {
      regular = false;
      try {
        journalFailed(
          deps.db,
          {
            tick: deps.tick,
            issue_id: job.issue_id,
            action: 'merge_job',
            rule: '3.3',
            payload: { job: job.id },
          },
          error,
          deps.now,
        );
        updateMergeJob(deps.db, job.id, { status: 'pending', step: null }, deps.now());
      } catch {
        // Scheitert schon das Buchen, bleibt der Job auf `running`; Regel 2.9 stellt ihn zurück,
        // sobald er nicht mehr in `activeJobs` steht.
      }
    } finally {
      deps.activeJobs.delete(job.id);
      deps.jobs.running.delete(job.id);
    }
    if (!regular) return;
    for (const listener of [...deps.jobs.ended]) {
      try {
        listener();
      } catch {
        // Ein Weckruf, der wirft, hält weder den Job noch die übrigen Listener auf.
      }
    }
  })();
  done.catch(() => {});
  deps.jobs.running.set(job.id, { abort, done });
}

// --- Runs -------------------------------------------------------------------------------------

function harnessOf(deps: EngineDeps, run: string): string | null {
  return getRun(deps.db, run)?.harness ?? null;
}

function runtimeFor(deps: EngineDeps, harness: string | null): HarnessRuntime {
  const kind = harness === null ? undefined : deps.cfg.harnesses[harness]?.runtime;
  const runtime = kind === undefined ? undefined : deps.runtimes[kind];
  if (runtime === undefined) throw new BackeError('validation', m.noRuntime(harness ?? ''));
  return runtime;
}

function closeRun(deps: EngineDeps, run: string, status: RunStatus): void {
  updateRun(deps.db, run, { status, ended_at: deps.now().toISOString() });
}

/**
 * Setzt die unbekannte Phase auf die erste des Workflows zurück: `backstube.phase` neu, `status`
 * weg, Kommentar mit dem Grund; ein Fehlversuch wird nicht gebucht (`backstube.md §2.5.1`).
 */
async function resetPhase(
  deps: EngineDeps,
  a: Extract<Action, { kind: 'reset_phase' }>,
): Promise<undefined> {
  await writeIssue(deps, a, (issue) => [
    ...editProps(issue, { 'backstube.phase': a.to, 'backstube.status': null }),
    {
      op: 'comment.add',
      id: a.issue,
      body: phaseResetComment(a.from, a.to, a.workflow),
    },
  ]);
  return undefined;
}

/**
 * Schließt den Run, den ein Neustart oder `hold` ablöst, als `killed`, sofern er noch auf `running`
 * steht; ein Run, den Regel 2.1 schon beendet hat, behält sein Ende.
 */
function closeReplaced(deps: EngineDeps, run: string): void {
  if (getRun(deps.db, run)?.status === 'running') closeRun(deps, run, 'killed');
}

async function closeAndBook(
  deps: EngineDeps,
  a: Target & { rule: RuleId; run: string; attempts?: number; failWaiting?: true },
  status: RunStatus,
): Promise<undefined> {
  closeRun(deps, a.run, status);
  const props: Props = {
    ...(a.attempts === undefined ? {} : { 'backstube.attempts': a.attempts }),
    ...(a.failWaiting === true ? { 'backstube.status': 'failed' } : {}),
  };
  if (Object.keys(props).length > 0) await writeProps(deps, a, props);
  if (status === 'failed' || status === 'stalled') await sessionFailed(deps, a.rule, a.run);
  return undefined;
}

/**
 * Bremse bei systemischen Harness-Fehlern (`backstube.md §2.6.5`): zählt eine gescheiterte Session
 * ihres Harness; zieht die dritte in Folge ohne abgeschlossenen Turn die Bremse, stehen Pause und
 * Grund im Journal, und die Meldung `paused` geht hinaus.
 */
async function sessionFailed(deps: EngineDeps, rule: RuleId, runId: string): Promise<void> {
  const run = getRun(deps.db, runId);
  if (run === undefined) return;
  const reason = harnessFailed(deps.db, run);
  if (reason === undefined) return;
  journalEvent(
    deps.db,
    {
      tick: deps.tick,
      action: 'pause',
      rule,
      run_id: run.id,
      issue_id: run.issue_id,
      payload: reason,
    },
    'succeeded',
    deps.now,
  );
  await tell(deps, async () => ({ event: 'paused', rule, text: notifyText.pausedHarness(reason) }));
}

/**
 * Der frische Stand vor dem Start (`backstube.md §2.6.1`): gemerged oder mangels Ziel-Ref
 * übersprungen; `fetch_failed` nennt einen gescheiterten Fetch (gemerged dann der zuletzt geholte
 * Stand).
 */
type FreshStart = { fresh_base: 'merged' | 'skipped'; fetch_failed?: string };

/**
 * Eine gestartete Session, mit dem frischen Stand, falls einer vor ihr lag; `resumed_from` nennt den
 * geparkten Run, den sie fortsetzt, `resume_fallback` den Grund, aus dem sie trotz geparkter Session
 * frisch startet (`rueckfragen.md §2.5`).
 */
type Started = {
  run: string;
  handle: string;
  resumed_from?: string;
  resume_fallback?: ResumeFallback;
} & Partial<FreshStart>;

/**
 * Was ein Start ergibt: eine Session, ein angehaltenes Issue oder, nach einem Konflikt beim
 * frischen Stand (`backstube.md §2.6.1`), die Zeile in `failures`, aus der `integrate` startet.
 */
type StartResult =
  | Started
  | { held: string }
  | { awaiting: string }
  | { integrate: number; conflicts: string[] };

type Start = Target & {
  slot: string;
  plan: StartPlan;
  resetAttempts: boolean;
  bumpRound: boolean;
  /** Bei `restart` der Run der früheren Instanz; er wird `killed`, sobald der neue Run steht. */
  replaces?: string;
  /** Schon vorbereitetes Arbeitsverzeichnis (`start_integrate`); sonst bereitet der Start es vor. */
  prepared?: Prepared;
};

/** `kv`-Schlüssel der unerwarteten Fehler beim Sync einer `integrate`-Runde in Folge, je Zeile. */
const integrateErrorsKey = (failure: number): string => `integrate_errors:${failure}`;

/** `kv`-Schlüssel der unerwarteten Fehler des frischen Stands in Folge, je Issue (§2.6.1). */
const freshBaseErrorsKey = (issue: string): string => `fresh_base_errors:${issue}`;

/** `kv`-Schlüssel der gescheiterten Commits der freigegebenen Status-Zeile in Folge (§2.5.7). */
const approvalCommitErrorsKey = (issue: string): string => `approval_commit_errors:${issue}`;

/**
 * Ein Merge des Ziel-Branches mit Zähler: der Sync einer `integrate`-Runde (`backstube.md §2.6.4`,
 * Punkt 1, `integrate_errors:<failure-id>`) und der frische Stand (§2.6.1,
 * `fresh_base_errors:<issue>`). Unter `limits.attempts` Fehlern in Folge zählt `key` einen Wurf
 * und wirft weiter; der nächste Tick versucht es neu. Der Fehler, der die Grenze erreicht, hält das
 * Issue mit seiner ersten Zeile an (`text`). Ein Ergebnis setzt den Zähler zurück.
 */
async function counted<T extends object>(
  deps: EngineDeps,
  a: Target,
  key: string,
  text: (count: number, line: string) => string,
  sync: () => Promise<T>,
): Promise<T | { held: string }> {
  try {
    const out = await sync();
    kvDelete(deps.db, key);
    return out;
  } catch (error) {
    const count = Number(kvGet(deps.db, key) ?? 0) + 1;
    if (count < deps.cfg.limits.attempts) {
      kvSet(deps.db, key, String(count));
      throw error;
    }
    const held = await hold(deps, a, text(count, errorLine(error)));
    kvDelete(deps.db, key);
    return held;
  }
}

/** `kv`-Schlüssel der Fehlschläge von `prepare` in Folge, je Issue und Phase. */
const prepareFailuresKey = (issue: string, phase: string): string =>
  `prepare_failures:${issue}:${phase}`;

/**
 * Löscht die Fehlschlag-Zähler von `prepare` eines Issues, aller Phasen, und den des frischen
 * Stands (Reaper, Issue erledigt).
 */
export function clearPrepareFailures(deps: Pick<EngineDeps, 'db'>, issue: string): void {
  kvDeletePrefix(deps.db, `prepare_failures:${issue}:`);
  kvDelete(deps.db, freshBaseErrorsKey(issue));
  kvDelete(deps.db, approvalCommitErrorsKey(issue));
}

/** Wie viele Fehlschläge in Folge, seit wann und wann zuletzt (ISO). */
type PrepareFailures = { count: number; first: string; last: string };

/** Die Serie aus `kv`; ein unlesbarer Wert zählt als keine. */
function readFailures(deps: EngineDeps, key: string): PrepareFailures | undefined {
  const raw = kvGet(deps.db, key);
  if (raw === undefined) return undefined;
  try {
    const v = JSON.parse(raw) as Partial<PrepareFailures>;
    return typeof v.count === 'number' && typeof v.first === 'string' && typeof v.last === 'string'
      ? (v as PrepareFailures)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * `workdirs.prepare` mit Zähler (`backstube.md §2.5.3`, Punkt 2): Ein Wurf (etwa ein gescheiterter
 * Fetch) überspringt den Start in diesem Tick; Zahl, erster und letzter Fehlschlag stehen in `kv`.
 * Liegen zwischen zwei Fehlschlägen mehr als `10 × limits.tick_s`, beginnt eine neue Serie. Der
 * Hold `prepare_failed` mit der letzten Meldung folgt erst, wenn es mindestens `limits.attempts`
 * Fehlschläge in Folge sind und der erste mindestens `10 × limits.tick_s` zurückliegt: Nach einer Änderung im Backlog folgen Ticks unmittelbar aufeinander (`run-loop.ts`),
 * und eine kurze Netzstörung soll nichts anhalten. Jedes andere Ergebnis setzt den Zähler zurück.
 * `kv` statt Journal: Dort hieße ein `failed` des Starts nicht sicher, dass `prepare` scheiterte
 * (auch Push und Claim scheitern dort), und das Journal wird gekürzt.
 */
async function prepareCounted(
  deps: EngineDeps,
  s: Start,
  issue: Issue,
  workflow: WorkflowDef,
): Promise<Prepared | Hold> {
  const key = prepareFailuresKey(s.issue, s.plan.phase.name);
  try {
    const prepared = await deps.workdirs.prepare({ issue, workflow });
    kvDelete(deps.db, key);
    return prepared;
  } catch (error) {
    if (!(error instanceof BackeError)) throw error;
    const now = deps.now();
    const stamp = now.toISOString();
    const floorMs = 10 * deps.cfg.limits.tick_s * 1000;
    const read = readFailures(deps, key);
    // Lag zwischen zwei Fehlern mehr als die Frist (Rechner zu, Backstube gestoppt, Issue
    // angehalten), ist die Serie unterbrochen: Der neue Fehler beginnt eine eigene.
    const before =
      read !== undefined && now.getTime() - Date.parse(read.last) <= floorMs ? read : undefined;
    const failures: PrepareFailures = {
      count: (before?.count ?? 0) + 1,
      first: before?.first ?? stamp,
      last: stamp,
    };
    const settled =
      failures.count >= deps.cfg.limits.attempts &&
      now.getTime() - Date.parse(failures.first) >= floorMs;
    if (!settled) {
      kvSet(deps.db, key, JSON.stringify(failures));
      throw error;
    }
    kvDelete(deps.db, key);
    return {
      hold: {
        code: 'prepare_failed',
        detail: { attempts: String(failures.count), message: backlogLineOf(error) },
      },
    };
  }
}

/**
 * Proposal-Bezug beim ersten Start eines Issues (`backstube.md §2.5.7` Punkt 2): nur mit
 * `backstube.proposal` und ohne früheren Run; spätere Phasen prüfen nicht erneut. Ein Repo ohne
 * lokalen Pfad oder `default_ref` ist Sache des Arbeitsverzeichnisses, nicht dieser Prüfung.
 */
async function proposalOf(
  deps: EngineDeps,
  issue: Issue,
): Promise<{ hold: HoldReason; path: string; repo: string } | undefined> {
  const path = backstubeView(issue).proposal;
  if (path === undefined || listRuns(deps.db, { issues: [issue.id as string] }).length > 0) {
    return undefined;
  }
  const ref = mainRepoRef(issue);
  if (ref === undefined) return undefined;
  let name: string;
  try {
    name = parseRepoRef(ref).name;
  } catch (error) {
    if (!(error instanceof BackeError)) throw error;
    return undefined;
  }
  let repo: Awaited<ReturnType<typeof locateRepo>>;
  try {
    repo = await locateRepo(await deps.as('backstube'), name);
  } catch (error) {
    if (noLocalPath(error)) return undefined;
    throw error;
  }
  if (repo.defaultRef === undefined) return undefined;
  const hold = await checkProposal({
    clone: repo.path,
    canonical: repo.canonical,
    defaultRef: repo.defaultRef,
    path,
  });
  return hold === undefined ? undefined : { hold, path, repo: ref };
}

/**
 * Startet eine Phase: Arbeitsverzeichnis (ein `Hold` hält das Issue an), Run-Zeile ohne Handle,
 * Props als `backstube` in der Arbeitskopie des Hosts, aus der auch die Session liest, Env,
 * MCP-Server und Allowlist (`session.ts`), `spawn`, Handle. `s.slot` ist die Identität der Session;
 * das Modell der Phase geht nicht mit. Den Harness hält `runs.harness` fest, nicht
 * `backstube.harness`: Die setzt nur der Mensch, und `resolveStart` liest sie zuerst, sie hielte
 * sonst jede spätere Phase fest (`backstube.md §2.4`). Scheitert der Backlog-Write, schließt der
 * Run als `failed`; scheitert `spawn`, schließt er als `failed`, und der Fehlversuch wird gebucht.
 * Ein ersetzter Run schließt erst nach dem neuen `insertRun`: Bräche es dazwischen ab, sähe Regel
 * 2.3 `running` ohne laufenden Run und buchte einen Fehlversuch, den es nicht gab.
 */
async function startPhase(s: Start, a: Action, deps: EngineDeps): Promise<StartResult> {
  const issue = await readIssue(deps, s.issue);
  // Überholt, bevor etwas entsteht: keine Run-Zeile, der ersetzte Run bleibt, wie er ist.
  checkExpect(issue, s.expect);
  const workflow = deps.workflows.get(s.plan.workflow) as WorkflowDef;
  const proposal = await proposalOf(deps, issue);
  let approved: string | undefined;
  if (proposal !== undefined) {
    // Ein Proposal im Entwurf braucht die Freigabe des Menschen; alles andere hält an.
    const gate =
      proposal.hold.code === 'proposal_not_specified'
        ? await approvalGate(deps, s, issue, {
            path: proposal.path,
            repo: proposal.repo,
            status: proposal.hold.detail.status ?? '',
          })
        : await hold(deps, s, holdText(proposal.hold));
    if ('approved' in gate) approved = gate.approved;
    else {
      if (s.replaces !== undefined) closeReplaced(deps, s.replaces);
      return gate;
    }
  }
  const phase = s.plan.phase.name;
  // Vor `prepare`: Das legte ein gelöschtes `cwd` neu an (`rueckfragen.md §2.5`).
  const resuming = await resumeOf(deps, issue, phase);
  const prepared = s.prepared ?? (await prepareCounted(deps, s, issue, workflow));
  if ('hold' in prepared) {
    const held = await hold(deps, s, holdText(prepared.hold));
    if (s.replaces !== undefined) closeReplaced(deps, s.replaces);
    return held;
  }
  const resumed: typeof resuming =
    resuming !== undefined && 'from' in resuming && resuming.from.cwd !== prepared.cwd
      ? { fallback: 'cwd_changed' }
      : resuming;
  const fresh = await freshBase(deps, s, issue, workflow, prepared);
  if (fresh !== undefined && !('fresh_base' in fresh)) {
    if (s.replaces !== undefined) closeReplaced(deps, s.replaces);
    return fresh;
  }
  if (approved !== undefined && proposal !== undefined && workflow.cwd === 'worktree') {
    const { path } = proposal;
    const specified = await counted(
      deps,
      s,
      approvalCommitErrorsKey(s.issue),
      (count, line) => approvalCommitErrorText(path, count, line),
      async () => {
        await specifyInBranch(deps, prepared.cwd, path, approved);
        return { specified: true };
      },
    );
    if ('held' in specified) {
      if (s.replaces !== undefined) closeReplaced(deps, s.replaces);
      return specified;
    }
  }
  // Jede andere Phase als `integrate` beendet eine Rückkehr aus ihr (`backstube.md §2.6.1`).
  if (phase !== INTEGRATE_PHASE.name) kvDelete(deps.db, integrateReturnKey(s.issue));
  const from = resumed !== undefined && 'from' in resumed ? resumed.from : undefined;
  const resume =
    resumed === undefined || !('from' in resumed)
      ? undefined
      : {
          session: resumed.from.acp_session as string,
          prompt: resumePrompt({ answers: resumed.answers, vetoes: resumed.vetoes }),
        };
  const runtime = runtimeFor(deps, s.plan.harness);
  const stamp = deps.now().toISOString();
  const run = insertRun(deps.db, {
    issue_id: s.issue,
    phase,
    slot: s.slot,
    harness: s.plan.harness,
    cwd: prepared.cwd,
    handle: null,
    status: 'running',
    started_at: stamp,
    heartbeat_at: stamp,
    ...(from === undefined ? {} : { resumed_from: from.id }),
  });
  if (s.replaces !== undefined) closeReplaced(deps, s.replaces);
  deps.hooks?.crashPoint?.(a, 'run_inserted');
  try {
    await writeIssue(deps, s, (current) => [
      ...editProps(current, {
        'backstube.status': 'running',
        'backstube.session': run.id,
        ...(s.resetAttempts ? { 'backstube.attempts': 0 } : {}),
        ...(s.bumpRound ? { 'backstube.round': backstubeView(current).round + 1 } : {}),
      }),
      ...staleManifest(deps, current),
    ]);
  } catch (error) {
    closeRun(deps, run.id, 'failed');
    throw error;
  }
  deps.hooks?.crashPoint?.(a, 'props_written');
  let handle: string;
  try {
    // Ohne Haupt-Repo legt `prepare` ein Scratch-Verzeichnis an, auch bei `cwd: repo`.
    const mode = prepared.repo === undefined ? 'scratch' : workflow.cwd;
    // Hier statt vor der Run-Zeile: Eine kaputte `.mcp.json` bucht dann einen Fehlversuch und
    // eskaliert nach `limits.attempts`, statt jeden Tick still zu scheitern.
    const parts = await sessionParts({
      cfg: deps.cfg,
      backe: deps.backe,
      slot: s.slot,
      issue: s.issue,
      phase,
      harness: s.plan.harness,
      cwd: prepared.cwd,
      ...(prepared.repo === undefined ? {} : { repo: prepared.repo }),
      mode,
      run: run.id,
    });
    const backstube = await deps.as('backstube');
    const sprint = goalSprintOf(
      backstube,
      deps.db,
      (await openSnapshot(backstube)).snapshot,
      s.issue,
    );
    handle = await runtime.spawn({
      run: run.id,
      issue: s.issue,
      phase,
      slot: s.slot,
      harness: s.plan.harness,
      ...(s.plan.model === undefined ? {} : { model: s.plan.model }),
      prompt: startPrompt({
        issue: s.issue,
        workflow: s.plan.workflow,
        mode,
        phase,
        skills: s.plan.skills,
        human: deps.cfg.human,
        ...(deps.cfg.triage === null ? {} : { triage: deps.cfg.triage }),
        ...(sprint === undefined ? {} : { sprint }),
        ...phaseTransitions(
          workflow,
          phase,
          phase === INTEGRATE_PHASE.name ? kvGet(deps.db, integrateReturnKey(s.issue)) : undefined,
        ),
        ...afterIntegrate(deps, s, run.id),
        ...promptClauses(deps, s.plan, issue),
      }),
      cwd: prepared.cwd,
      mode,
      addDirs: prepared.addDirs,
      // Jede Phase mit Run darf Rückfragen stellen, nur die Triage nicht (`rueckfragen.md §2.2`).
      elicitation: true,
      ...(resume === undefined ? {} : { resume }),
      ...parts,
    });
  } catch (error) {
    closeRun(deps, run.id, 'failed');
    // Ohne `expect`: Der Stand ist der, den dieser Start eben geschrieben hat. Eine Fortsetzung
    // nennt wieder den geparkten Run, damit der nächste Start ihn erneut aufnimmt.
    await writeIssue(deps, { issue: s.issue }, (current) =>
      editProps(current, {
        'backstube.attempts': backstubeView(current).attempts + 1,
        'backstube.status': 'failed',
        ...(from === undefined ? {} : { 'backstube.session': from.id }),
      }),
    );
    await sessionFailed(deps, a.rule, run.id);
    const reason = error instanceof Error ? error.message : String(error);
    throw new BackeError('unexpected', m.spawnFailed(run.id, reason));
  }
  updateRun(deps.db, run.id, { handle });
  // Erst die gestartete Session verbraucht Vetos und den fortgesetzten Aufruf; offene Aufrufe
  // anderer geparkter Runs räumt der Reaper ab (`rueckfragen.md §2.5`).
  kvDelete(deps.db, resumeVetoesKey(s.issue));
  if (from !== undefined) kvDelete(deps.db, `${ASK_CALL_PREFIX}${from.id}`);
  return {
    run: run.id,
    handle,
    ...fresh,
    ...(from === undefined ? {} : { resumed_from: from.id }),
    ...(resumed !== undefined && 'fallback' in resumed
      ? { resume_fallback: resumed.fallback }
      : {}),
  };
}

/**
 * Ein Manifest, das beim Start einer Phase noch hängt, ist veraltet und fällt im Start-Batch weg
 * (`backstube.md §2.5.5`, »Manifest verbrauchen«); sonst scheiterte das nächste `attachment_add`
 * am vergebenen Namen. Ausgenommen ist die Doku-Merge-Schleife (`inDocsLoop`): Dort gehört
 * `split.json` dem Doku-Job, auch durch `integrate` und das folgende Review.
 */
function staleManifest(deps: EngineDeps, issue: Issue): OpOf<'attach.rm'>[] {
  if (!hasManifest(issue)) return [];
  if (inDocsLoop(listMergeJobs(deps.db, { issues: [issue.id] }), issue.id)) return [];
  return [{ op: 'attach.rm', id: issue.id, name: SPLIT_FILE }];
}

/**
 * Frischer Stand vor dem Start (`backstube.md §2.6.1`): nur für eine Phase mit `fresh_base` ohne
 * früheren Run dieser Phase, im Modus `worktree`. Nach dem Merge startet die Phase, auch nach
 * einem gescheiterten Fetch mit dem zuletzt geholten Stand (§2.5.3); das Ergebnis nennt es
 * (`fresh_base`, `fetch_failed`). Stehen im Worktree Dateien, die der Merge überschriebe, hält das
 * Issue an wie vor einer `integrate`-Runde (§2.6.4, Punkt 1). Unerwartete Fehler des Merges zählt
 * `fresh_base_errors:<issue>` wie `integrate_errors` (`counted`).
 *
 * Ein Konflikt startet nichts: Zeile in `failures` ohne Merge-Job mit `round = backstube.round +
 * 1` (wie `recordFailure` im Runner), `integrate_return:<issue>` mit der Phase, dann ein Batch
 * `backstube.phase: integrate` ohne `backstube.status`. Regel 3.1 startet daraus die Runde.
 * Bräche es zwischen Zeile und Batch ab, stünde das Issue noch auf dieser Phase, und ihr nächster
 * Start fände denselben Konflikt: Eine anstehende Zeile ohne Job mit seinem Fingerprint wird
 * dann wiederverwendet, denn eine zweite hielte Regel 2.4 für eine Wiederholung.
 */
async function freshBase(
  deps: EngineDeps,
  s: Start,
  issue: Issue,
  workflow: WorkflowDef,
  prepared: Prepared,
): Promise<FreshStart | Exclude<StartResult, Started> | undefined> {
  const phase = s.plan.phase.name;
  if (!s.plan.phase.fresh_base || workflow.cwd !== 'worktree' || prepared.repo === undefined) {
    return undefined;
  }
  if (listRuns(deps.db, { issues: [s.issue] }).some((r) => r.phase === phase)) return undefined;
  const repo = await locateRepo(await deps.as('backstube'), prepared.repo);
  if (repo.defaultRef === undefined) return undefined;
  const branch = issueBranch(s.issue);
  const out = await counted(
    deps,
    s,
    freshBaseErrorsKey(s.issue),
    (count, line) => freshBaseErrorText(phase, count, line),
    () => mergeFreshBase({ deps, cwd: prepared.cwd, repo, branch }),
  );
  if ('held' in out) return out;
  const fetch = out.fetchFailed === undefined ? {} : { fetch_failed: out.fetchFailed };
  if ('merged' in out) return { fresh_base: 'merged', ...fetch };
  if ('skipped' in out) return { fresh_base: 'skipped', ...fetch };
  if ('overwritten' in out) {
    return hold(deps, s, integrateOverwrittenText(branch, out.target, out.overwritten));
  }
  const fingerprint = conflictFingerprint(out.conflicts);
  const booked = listFailures(deps.db, s.issue).find(
    (f) => f.merge_job_id === null && f.feedback === null && f.fingerprint === fingerprint,
  );
  const row =
    booked ??
    insertFailure(
      deps.db,
      {
        issue_id: s.issue,
        round: backstubeView(issue).round + 1,
        kind: 'conflict',
        fingerprint,
        merge_job_id: null,
      },
      deps.now(),
    );
  kvSet(deps.db, integrateReturnKey(s.issue), phase);
  await writeIssue(deps, s, (current) =>
    editProps(current, { 'backstube.phase': INTEGRATE_PHASE.name, 'backstube.status': null }),
  );
  return { integrate: row.id, conflicts: out.conflicts };
}

/**
 * Prozessfragen (jede Slot-Phase außer `integrate`), Split-Grenzen (`plan`, `intake`) und aktives
 * Gate der Phase für den Start-Prompt (`backstube.md §2.8`).
 */
function promptClauses(
  deps: EngineDeps,
  plan: StartPlan,
  issue: Issue,
): Pick<Parameters<typeof startPrompt>[0], 'choices' | 'split' | 'gate'> {
  const { phase } = plan;
  const { limits } = deps.cfg;
  return {
    ...(phase.role === 'slot' && phase.name !== INTEGRATE_PHASE.name
      ? { choices: plan.choices }
      : {}),
    ...(phase.name === 'plan' || phase.name === 'intake'
      ? { split: { planTasks: limits.plan_tasks, parts: limits.split_parts } }
      : {}),
    ...(phase.gate !== undefined && planGateActive(phase, backstubeView(issue), deps.cfg)
      ? { gate: phase.gate }
      : {}),
  };
}

/**
 * Folgt ein Review auf eine `integrate`-Runde, nennt sein Start-Prompt das Feedback-Objekt der
 * Runde und die Spitze des Issue-Branches vor dem Sync (`backstube.md §2.8`, §2.6.4 Punkt 4). Ob
 * es folgt, entscheidet der jüngste frühere Run einer anderen Phase (ohne Rückfrage-Sessions): So
 * bekommt auch ein Neustart desselben Reviews die Angaben, ein Review nach einem neuen Build nicht.
 */
function afterIntegrate(
  deps: EngineDeps,
  s: Start,
  run: string,
): { afterIntegrate?: { feedback: string; since: string } } {
  if (s.plan.phase.role !== 'reviewer') return {};
  const before = listRuns(deps.db, { issues: [s.issue] }).filter(
    (r) => r.id !== run && r.phase !== s.plan.phase.name && r.phase !== 'ask',
  );
  if (before.at(-1)?.phase !== INTEGRATE_PHASE.name) return {};
  const feedback = listFailures(deps.db, s.issue)
    .filter((f) => f.feedback !== null)
    .sort((x, y) => x.id - y.id)
    .at(-1)?.feedback;
  const head = kvGet(deps.db, integrateHeadKey(s.issue));
  if (feedback === undefined || feedback === null || head === undefined) return {};
  return { afterIntegrate: { feedback, since: head.slice(0, SHORT_SHA) } };
}

// --- Claim ------------------------------------------------------------------------------------

type Claimed = { order: number; issue: string; next?: Action };

/** Ein Claim und ob er das Issue neu übernommen hat (`false`: das eigene, schon gehaltene). */
type ClaimHit = { issue: Issue; fresh: boolean };

/**
 * Regel 3.2: je aktivem Auftrag in Reihenfolge ein Claim als Slot; ohne Kandidat der nächste
 * Auftrag, ohne Kandidat in allen ein `skipped`. Den Start plant der Claim gleich mit
 * (`next`), nur für ein neu übernommenes Issue mit einer Phase des Slots; alles andere (das eigene
 * Issue, Reviewer- und Merge-Phasen) entscheidet Regel 3.1 im nächsten Tick mit ihren Prüfungen.
 */
async function claim(
  a: Extract<Action, { kind: 'claim' }>,
  deps: EngineDeps,
): Promise<Claimed | Skipped> {
  const ctx = await deps.as(a.slot);
  const active = new Map(listOrders(deps.db, { state: [...LIVE_ORDER] }).map((o) => [o.id, o]));
  for (const id of a.orders) {
    const order = active.get(id);
    if (order === undefined) continue;
    const hit = await claimIn(ctx, order, a, deps);
    if (hit === undefined) continue;
    deps.hooks?.crashPoint?.(a, 'claimed');
    const next = hit.fresh ? await startAfterClaim(hit.issue, order, a.slot, deps) : undefined;
    return { order: id, issue: hit.issue.id, ...(next === undefined ? {} : { next }) };
  }
  return new Skipped('no_candidate');
}

/**
 * »Slot gleich Identität« braucht genau einen Gewinner (`backstube.md §2.9.3`, `backe.md
 * §2.16.5`): Die Slots claimen blockierend mit Push, auch im Modus `manual`, sonst sähe ein Slot
 * den nur lokalen Claim des anderen nie und claimte dasselbe Issue.
 */
const BLOCKING: ClaimOptions = { sync: 'always' };

/** Gründe der Ops-Schicht, aus denen ein Claim-Kandidat übergangen wird. */
const PASSED_OVER = ['occupied', 'not_claimable'];

/** Ist der Kandidat nicht (mehr) claimbar: weg, nicht bereit oder ein Vorfahr belegt? */
function passedOver(error: unknown): boolean {
  if (!(error instanceof BackeError)) return false;
  if (error.code === 'not_found') return true;
  const reason = (error.details as { reason?: unknown } | undefined)?.reason;
  return typeof reason === 'string' && PASSED_OVER.includes(reason);
}

/** Der Claim eines Auftrags oder `undefined`, wenn der Auftrag keinen Kandidaten hat. */
async function claimIn(
  ctx: ResolvedContext,
  order: OrderRow,
  a: Extract<Action, { kind: 'claim' }>,
  deps: EngineDeps,
): Promise<ClaimHit | undefined> {
  if (order.kind === 'issue') {
    for (const candidate of await issueCandidates(ctx, order, a)) {
      try {
        const outcome = await claimIssue(ctx, candidate, deps.sync, BLOCKING);
        const { snapshot } = await openSnapshot(ctx);
        const issue = snapshot.issues.get(candidate)?.data;
        if (issue !== undefined) return { issue, fresh: outcome.commit !== undefined };
      } catch (error) {
        if (!passedOver(error)) throw error;
      }
    }
    return undefined;
  }
  if (order.level === 'top') {
    const hit = await claimPart(ctx, order, a, deps);
    if (hit !== undefined) return hit;
  }
  const q: NextQuery = {
    [order.kind]: order.ref,
    exclude: a.exclude,
    all: true,
    ...(order.level === 'top' ? { level: 'top' as const } : {}),
  };
  try {
    const next = await nextClaim(ctx, q, deps.sync, BLOCKING);
    return { issue: next.issue, fresh: !next.resumed };
  } catch (error) {
    if (error instanceof BackeError && error.code === 'not_found') return undefined;
    throw error;
  }
}

/**
 * Regel 3.2 mit `level: top` in Sprint und Projekt: Die Teile eines aufgeteilten Issues (Phase
 * `close`, nach Rang) gehen den ganzen Einheiten vor (`backstube.md §2.5.5`). Der erste bereite Teil
 * ohne `exclude` und ohne fremden Assignee gewinnt, wenn sein Claim gelingt; ein übergangener Claim
 * (`occupied`, `not_claimable`, `not_found`) führt zum nächsten. Ohne Teil `undefined`, dann gilt
 * `nextClaim`.
 */
async function claimPart(
  ctx: ResolvedContext,
  order: OrderRow,
  a: Extract<Action, { kind: 'claim' }>,
  deps: EngineDeps,
): Promise<ClaimHit | undefined> {
  const { snapshot } = await openSnapshot(ctx);
  const all = new Map<string, Issue>();
  for (const [id, stored] of snapshot.issues) all.set(id, stored.data);
  const scope = new Set(orderScope(ctx, order, snapshot, all));
  const splits = listIssuesIn(ctx, snapshot, { states: ['all'], all: true, sort: 'rank' })
    .items.map((i) => i.issue)
    .filter((i) => scope.has(i.id) && !isSettled(i.state) && backstubeView(i).phase === 'close');
  for (const split of splits) {
    const ready = (
      await listIssues(ctx, { parent: split.id, mode: 'ready', all: true, sort: 'rank' })
    ).items
      .map((i) => i.issue)
      .filter(
        (i) => !a.exclude.includes(i.id) && (i.assignee === undefined || i.assignee === a.slot),
      );
    for (const part of ready) {
      try {
        const outcome = await claimIssue(ctx, part.id, deps.sync, BLOCKING);
        const issue = (await openSnapshot(ctx)).snapshot.issues.get(part.id)?.data;
        if (issue !== undefined) return { issue, fresh: outcome.commit !== undefined };
      } catch (error) {
        if (!passedOver(error)) throw error;
      }
    }
  }
  return undefined;
}

/**
 * Kandidaten eines Issue-Auftrags. Mit `level: top` ist die Einheit die Wurzel samt Teilbaum, also
 * die Wurzel selbst (`backe.md §2.23`). Sonst die bereiten Issues des Teilbaums (`parent`
 * in-memory), das Issue selbst zuerst, dann in Rang-Reihenfolge; ohne `exclude` und ohne Issues,
 * die schon jemand anderem gehören. Einen belegten Vorfahren meldet erst der Claim (`occupied`);
 * der Kandidat wird dann übergangen.
 */
async function issueCandidates(
  ctx: ResolvedContext,
  order: OrderRow,
  a: Extract<Action, { kind: 'claim' }>,
): Promise<string[]> {
  const root = order.ref;
  if (order.level === 'top') return a.exclude.includes(root) ? [] : [root];
  const { snapshot } = await openSnapshot(ctx);
  const children = new Map<string, string[]>();
  for (const [id, stored] of snapshot.issues) {
    const parent = stored.data.parent;
    if (parent !== undefined) children.set(parent, [...(children.get(parent) ?? []), id]);
  }
  const subtree = new Set([root]);
  for (const id of subtree) for (const child of children.get(id) ?? []) subtree.add(child);
  const ready = (await listIssues(ctx, { mode: 'ready', all: true, sort: 'rank' })).items
    .map((i) => i.issue)
    .filter(
      (i) =>
        subtree.has(i.id) &&
        !a.exclude.includes(i.id) &&
        (i.assignee === undefined || i.assignee === a.slot),
    )
    .map((i) => i.id);
  return ready.includes(root) ? [root, ...ready.filter((id) => id !== root)] : ready;
}

/**
 * Was nach einem neuen Claim im selben Tick folgt: der Start als Slot, ein Hold oder nichts.
 * Belegt im Modus `repo` schon eine andere Session das Repo, folgt nichts; das Issue bleibt
 * geclaimt, und Regel 3.1 startet es in einem späteren Tick (`backstube.md §2.5.3`). Die Starts
 * dieses Ticks stehen schon als Runs in der DB, der frische Snapshot kennt sie.
 */
async function startAfterClaim(
  issue: Issue,
  order: OrderRow,
  slot: string,
  deps: EngineDeps,
): Promise<Action | undefined> {
  const plan = resolveStart(issue, order, deps.cfg, deps.workflows);
  if ('hold' in plan) {
    return { rule: '3.2', kind: 'hold', issue: issue.id, reason: holdText(plan.hold) };
  }
  if ('reset' in plan) return { rule: '3.2', kind: 'reset_phase', issue: issue.id, ...plan.reset };
  if (plan.phase.role !== 'slot') return undefined;
  if (cloneRepoOf(issue, order, deps.cfg, deps.workflows) !== undefined) {
    const snapshot = await buildSnapshot(deps, deps.tick);
    const ctx = { cfg: deps.cfg, workflows: deps.workflows, planned: [] };
    if (repoModeBusy(snapshot, issue, ctx)) return undefined;
  }
  const runs = listRuns(deps.db, { issues: [issue.id] });
  return {
    rule: '3.2',
    kind: 'start_phase',
    issue: issue.id,
    slot,
    plan,
    ...startFlags(issue, runs, plan, deps.workflows),
  };
}

// --- Regel 2.6: Abschluss eines aufgeteilten Issues ---------------------------------------------

/** Claimt `issue` als `role`, blockierend mit Push; `Skipped`, wenn es nicht (mehr) claimbar ist. */
async function claimAs(
  deps: EngineDeps,
  role: string,
  issue: string,
): Promise<Skipped | undefined> {
  try {
    await claimIssue(await deps.as(role), issue, deps.sync, BLOCKING);
    return undefined;
  } catch (error) {
    if (!passedOver(error)) throw error;
    return new Skipped('not_claimable');
  }
}

/** Hold-Grund für einen Teil auf `cancelled` oder `rejected`, wie Regel 2.6 ihn schreibt. */
const stoppedText = (part: Issue): string => closePartStoppedText(part.id as string, part.state);

/**
 * Ein Claim der Backstube, den ein abgebrochener Tick liegen ließ (`in_progress`, Assignee
 * `backstube`), geht bei einem offenen Teil zurück: wartend wie nach dem Split (`awaitPartsOps`).
 * Unter dem Write-Lock gilt der frische Stand; sonst bleibt das Issue, wie es ist.
 */
async function releaseOwnClaim(id: string, deps: EngineDeps): Promise<void> {
  await writeBackstube(deps, (snapshot) => {
    const issue = issueIn(snapshot, id);
    const view = backstubeView(issue);
    if (issue.state !== 'in_progress' || issue.assignee !== 'backstube') return [];
    if (view.phase !== 'close' || view.proposal !== undefined) return [];
    const late = closeBlocker(snapshot, id);
    if (late === undefined || !('open' in late)) return [];
    return awaitPartsOps(issue, snapshot.config.workflow.strict);
  });
}

/**
 * Vor dem Claim nach Regel 2.6: Steht das Issue noch wie geplant da, und ist jeder Teil im ganzen
 * Backlog erledigt (`closeBlocker`)? Der Snapshot des Planers kennt nur die Teile im Umfang des
 * Auftrags; einen Teil, den der Mensch in einen anderen Sprint oder ein anderes Projekt verschoben
 * hat, sieht erst diese Prüfung. Ein offener Teil → `Skipped`, das Issue bleibt, wie es ist; ein
 * Teil auf `cancelled` oder `rejected` → `on_hold` mit Hinweis auf ihn, wie Regel 2.6.
 */
async function closeReady(
  a: Target,
  deps: EngineDeps,
): Promise<Skipped | { held: string } | undefined> {
  const { snapshot } = await openSnapshot(await deps.as('backstube'));
  checkExpect(issueIn(snapshot, a.issue), a.expect);
  const blocker = closeBlocker(snapshot, a.issue);
  if (blocker === undefined) return undefined;
  if ('open' in blocker) {
    await releaseOwnClaim(a.issue, deps);
    return new Skipped('part_open');
  }
  return hold(deps, a, stoppedText(blocker.stopped));
}

/**
 * Regel 2.6 ohne Proposal-Bezug (`backstube.md §2.5.5`, Punkt 5): erst `closeReady`, dann claimt
 * `backstube` das Issue und schreibt ohne Session einen Batch: Kommentar mit jedem Teil und seinem
 * Merge-Commit, `backstube.phase` und `backstube.status` entfernt, `done`. Im strikten Modus
 * (`workflow.strict`) geht der Move über `review` im selben Batch (§2.5.2). Steht das Issue schon
 * auf `done` oder hat der Mensch es inzwischen auf `on_hold` oder `blocked` gesetzt, schreibt er
 * nichts (`Skipped('paused')`; bei einem offenen Teil gilt weiter `awaitPartsOps`). Unter dem
 * Write-Lock prüft der Batch die Teile im ganzen Backlog erneut: Ist einer inzwischen offen,
 * gibt er den Claim zurück (wartend wie nach dem Split), ist einer `cancelled` oder `rejected`,
 * geht das Issue auf `on_hold`.
 */
async function closeIssue(
  a: Extract<Action, { kind: 'close_issue' }>,
  deps: EngineDeps,
): Promise<{ closed: string } | { held: string } | Skipped> {
  const ready = await closeReady(a, deps);
  if (ready !== undefined) return ready;
  const lost = await claimAs(deps, 'backstube', a.issue);
  if (lost !== undefined) return lost;
  let late: ReturnType<typeof closeBlocker>;
  let paused = false;
  await writeBackstube(deps, (snapshot) => {
    const issue = issueIn(snapshot, a.issue);
    const strict = snapshot.config.workflow.strict;
    late = undefined;
    paused = false;
    if (issue.state === 'done') return [];
    late = closeBlocker(snapshot, a.issue);
    // Ein Hold des Menschen zwischen Claim und Batch gewinnt: kein `done`, kein Hold-Move, kein
    // neues `blocked_by`. Nach `resume` greift Regel 2.6 über den eigenen Claim erneut.
    if (isPaused(issue) && !(late !== undefined && 'open' in late)) {
      paused = true;
      return [];
    }
    if (late === undefined) return closeOps(issue, closeParts(snapshot, a.issue), strict);
    if ('open' in late) return awaitPartsOps(issue, strict);
    return [
      {
        op: 'issue.move',
        id: a.issue,
        from: issue.state,
        to: 'on_hold',
        reason: stoppedText(late.stopped),
      },
    ];
  });
  if (paused) return new Skipped('paused');
  if (late === undefined) return { closed: a.issue };
  return 'open' in late ? new Skipped('part_open') : { held: stoppedText(late.stopped) };
}

/**
 * Regel 2.6 mit Proposal-Bezug: erst `closeReady`, dann claimt der Slot das Issue (blockierend,
 * wie Regel 3.2), dann startet die Phase `close` auf demselben Weg wie jeder Start (`startPhase`).
 * Scheitert der Start, hält der Slot das Issue, und Regel 3.1 setzt es im nächsten Tick fort.
 */
async function claimClose(
  a: Extract<Action, { kind: 'claim_close' }>,
  deps: EngineDeps,
): Promise<StartResult | { held: string } | Skipped> {
  const ready = await closeReady(a, deps);
  if (ready !== undefined) return ready;
  const lost = await claimAs(deps, a.slot, a.issue);
  if (lost !== undefined) return lost;
  const issue = await readIssue(deps, a.issue);
  const runs = listRuns(deps.db, { issues: [a.issue] });
  // Ohne `expect`: Der Claim hat den Stand verändert, gegen den geplant wurde.
  return startPhase(
    {
      issue: a.issue,
      slot: a.slot,
      plan: a.plan,
      ...startFlags(issue, runs, a.plan, deps.workflows),
    },
    a,
    deps,
  );
}
