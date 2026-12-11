/**
 * `backe loop start|stop|run|init|doctor|plan|tick|status|queue|workflows|log|pause|resume|revert` (backstube.md
 * §2.13).
 * Die Engine lädt nur per `await import()` aus `src/loop/index.ts`, damit `node:sqlite` in einem
 * eigenen Chunk bleibt (backstube.md §2.14); Typen kommen per `import type`.
 */
import type { Command } from 'commander';
import type { ResolvedContext } from '../../context/resolve.ts';
import { BackeError } from '../../core/errors.ts';
import type {
  Action,
  JournalEvent,
  LoopState,
  OrderArgs,
  OrderOption,
  PlanResult,
  Preview,
  PreviewItem,
  ResetIssue,
  ResetPlan,
  SetupAsk,
  SetupStep,
  StartOutcome,
  StartUi,
  TickResult,
  WorkflowListing,
} from '../../loop/index.ts';
import { doctorFailure } from '../../services/doctor.ts';
import { type CliIo, commandAborted } from '../io.ts';
import {
  action,
  type CommandEnv,
  emit,
  emitNotices,
  limitArg,
  type Runtime,
  subcommand,
  text,
} from '../options.ts';
import { columns, json, lines, renderHints, safeText } from '../output.ts';
import { checkLines } from './doctor.ts';
import { m } from './loop.messages.ts';

type LogOpts = { limit?: string; before?: string };

type ActionRow = { rule: string; action: string; issue?: string; slot?: string; detail: string };

const loadLoop = () => import('../../loop/index.ts');

/** Letzte Spalte von `loop log`: die Fehlermeldung eines `failed`, der Grund eines `skipped`. */
function logDetail(e: JournalEvent): string {
  const p = e.payload as { error?: { message?: unknown }; reason?: unknown } | null;
  const detail =
    e.status === 'failed' ? p?.error?.message : e.status === 'skipped' ? p?.reason : undefined;
  return typeof detail === 'string' ? detail : '';
}

/** Eine Aktion als Zeile; `detail` ist fester englischer Datentext, nicht lokalisiert. */
function actionRow(a: Action): ActionRow {
  const base = { rule: a.rule, action: a.kind };
  switch (a.kind) {
    case 'kill':
      return { ...base, issue: a.issue, detail: `run ${a.run} (${a.runStatus})` };
    case 'close_run':
      return { ...base, issue: a.issue, detail: `run ${a.run} (${a.runStatus})` };
    case 'book_crash':
      return { ...base, issue: a.issue, detail: `attempts ${a.attempts}` };
    case 'escalate':
      return { ...base, issue: a.issue, detail: `${a.reason} ${a.count}` };
    case 'resume':
      return { ...base, issue: a.issue, detail: '' };
    case 'stall':
      return { ...base, issue: a.issue, detail: `run ${a.run}` };
    case 'park':
      return { ...base, issue: a.issue, detail: `run ${a.run} (${a.reason})` };
    case 'close_issue':
      return { ...base, issue: a.issue, detail: '' };
    case 'claim_close':
    case 'restart':
    case 'start_phase':
    case 'start_integrate':
      return {
        ...base,
        issue: a.issue,
        slot: a.slot,
        detail: `${a.plan.workflow}/${a.plan.phase.name} (${a.plan.harness})`,
      };
    case 'reset_phase':
      return { ...base, issue: a.issue, detail: `${a.workflow}: ${a.from} -> ${a.to}` };
    case 'requeue_job':
      return { ...base, detail: `job ${a.job}` };
    case 'start_job':
    case 'abort_job':
      return { ...base, issue: a.issue, detail: `job ${a.job}` };
    case 'enqueue_merge':
      return { ...base, issue: a.issue, detail: '' };
    case 'split':
      return { ...base, issue: a.issue, detail: a.workflow };
    case 'hold':
      return { ...base, issue: a.issue, detail: a.reason };
    case 'announce_questions':
      return { ...base, issue: a.issue, detail: a.decisions.join(',') };
    case 'forget_questions':
      return { ...base, issue: a.issue, detail: '' };
    case 'claim':
      return { ...base, slot: a.slot, detail: `orders ${a.orders.join(',')}` };
    case 'finish_order':
    case 'order_active':
      return { ...base, detail: `order ${a.order}` };
    case 'order_stuck':
      return { ...base, detail: `order ${a.order}: ${a.hanging.map((h) => h.issue).join(',')}` };
    case 'start_triage':
      return { ...base, issue: a.issue, detail: `questions ${a.questions.join(',')}` };
    case 'end_triage':
      return {
        ...base,
        issue: a.issue,
        detail: `run ${a.run} (${a.runStatus}), attempts ${a.attempts}`,
      };
    case 'escalate_triage':
      return {
        ...base,
        issue: a.issue,
        detail: `attempts ${a.attempts}: ${a.questions.join(',')}`,
      };
    case 'forget_triage':
      return { ...base, issue: a.issue, detail: '' };
    case 'orphan_question':
      return { ...base, issue: a.issue, detail: `to ${a.to}` };
    case 'veto':
      return {
        ...base,
        issue: a.issue,
        detail: a.askedBy === undefined ? '' : `asked by ${a.askedBy}`,
      };
  }
}

/** Antwort auf eine Ja/Nein-Frage: `y`, `yes`, `j`, `ja` (in jeder Schreibung) sind Ja, alles andere Nein. */
const isYes = (answer: string): boolean => /^(y|yes|j|ja)$/i.test(answer.trim());

/**
 * Ein Kommando in Wörter zerlegt: Leerraum trennt, einfache und doppelte Anführungszeichen halten
 * zusammen, was zwischen ihnen steht, auch Leerraum und die jeweils andere Sorte; ein Wort darf
 * gequotete und ungequotete Teile mischen (`--x="a b"`). Escapes gibt es nicht. Leer heißt: keine
 * Wörter; ein nicht geschlossenes Anführungszeichen `undefined`.
 */
export function commandWords(answer: string): string[] | undefined {
  const words: string[] = [];
  let word: string | undefined;
  let quote: string | undefined;
  for (const ch of answer) {
    if (quote !== undefined) {
      if (ch === quote) quote = undefined;
      else word += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      word ??= '';
    } else if (/\s/.test(ch)) {
      if (word !== undefined) words.push(word);
      word = undefined;
    } else {
      word = (word ?? '') + ch;
    }
  }
  if (quote !== undefined) return undefined;
  if (word !== undefined) words.push(word);
  return words;
}

/** `commandWords` für eine Antwort; ein offenes Anführungszeichen ist `validation`. */
function words(answer: string): string[] {
  const parsed = commandWords(answer);
  if (parsed === undefined) {
    throw new BackeError('validation', m.unclosedQuote(answer), { hint: m.unclosedQuoteHint });
  }
  return parsed;
}

/**
 * Die Rückfragen der Einrichtung im Terminal: jede Frage über `io.prompt` mit `abortOnEnd`, denn
 * eine leere Antwort heißt hier »kein verify«, »keine Meldungen« oder »nein«; Ctrl-C und das Ende
 * der Eingabe brechen stattdessen ab, ebenso `signal`, das Signal des Befehls aus `withAbort`.
 * Kommandos zerfallen nach `commandWords`, `verify` an Semikolons, weil jeder Eintrag selbst ein
 * Kommando mit Argumenten ist.
 */
export function setupAsk(io: CliIo, signal?: AbortSignal): SetupAsk {
  const ask = (question: string) =>
    io.prompt(question, { abortOnEnd: true, ...(signal === undefined ? {} : { signal }) });
  return {
    verify: async (repo) =>
      (await ask(m.askVerify(repo)))
        .split(';')
        .map((c) => c.trim())
        .filter((c) => c !== ''),
    harnessCommand: async () => words(await ask(m.askHarness)),
    confirm: async (message) => isYes(await ask(`${message}${m.confirmSuffix}`)),
  };
}

type HoldText = (r: NonNullable<PreviewItem['obstacle']>) => string;

/** Bereitschaft eines Issues; lässt der Claim es aus, dessen Grund statt »wartet«. */
function readiness(i: PreviewItem): string {
  if (i.ready) return m.ready;
  if (i.not_ready === undefined) return m.waiting;
  return i.not_ready.code === 'phase_close'
    ? m.closing
    : m.repoPaused(i.not_ready.detail.repo ?? '');
}

/**
 * Vorschau als Zeilen: Ziel, je Issue eine Zeile in `next`-Reihenfolge, die Notbremse, falls sie
 * greift, zuletzt die Zahl der Hindernisse.
 */
export function previewLines(p: Preview, hold: HoldText): string[] {
  const paused = pausedParts(p.paused);
  const rows = p.items.map((i) => [
    i.id,
    i.state,
    readiness(i),
    `${i.workflow} (${i.workflow_source})`,
    i.repo_source === undefined ? (i.repo ?? '') : `${i.repo} (${i.repo_source})`,
    i.depends_on.join(','),
    i.obstacle === undefined ? '' : hold(i.obstacle),
  ]);
  return [
    safeText(`${p.target.kind} ${p.target.ref}`),
    ...(rows.length === 0 ? [m.noIssues] : columns(rows)),
    ...(paused.length === 0 ? [] : [m.dispatchPaused(paused)]),
    ...(p.obstacles > 0 ? [m.onHold(p.obstacles)] : []),
  ];
}

/** `StartOutcome` für `--format json`: `handedTo` wird `handed_to`, der Rest ist schon snake_case. */
export function startOutcomeJson(o: StartOutcome): Record<string, unknown> {
  const { handedTo, ...rest } = o;
  return { ...rest, ...(handedTo === undefined ? {} : { handed_to: handedTo }) };
}

function showSetup(env: CommandEnv, s: SetupStep): void {
  if (env.format === 'text') env.out(lines([safeText(`${s.status}  ${s.step}  ${s.detail}`)]));
}

/** Je Tick die Zeilen der Aktionen, die gewirkt haben; ein Tick ohne solche bleibt still. */
function showTick(env: CommandEnv, r: TickResult): void {
  if (env.format !== 'text' || r.done.length === 0) return;
  env.out(lines(actionLines(r.done.map(actionRow))));
}

/**
 * Die Oberfläche von `start`: Fortschritt nur im Text-Modus, JSON bleibt dem Ergebnis vorbehalten.
 * Mit `--format json` fragt `start` nie, auch nicht im Terminal: Es verhält sich wie ohne eines.
 * `signal` beendet eine offene Frage (`setupAsk`).
 */
export function startUi(env: CommandEnv, hold: HoldText, signal?: AbortSignal): StartUi {
  return {
    ...setupAsk(env.io, signal),
    tty: env.format === 'text' && env.io.stdinIsTTY && env.io.isTTY,
    showPreview: (p) => {
      if (env.format === 'text') env.out(lines(previewLines(p, hold)));
    },
    showSetup: (step) => showSetup(env, step),
    // Text: gleich auf stderr; JSON trägt sie im Ergebnis.
    showNotices: (notices, warnings) => emitNotices(env, notices, warnings),
    showTick: (r) => showTick(env, r),
    showReport: (_r, text) => {
      if (env.format === 'text') env.out(lines(text.split('\n').map(safeText)));
    },
  };
}

/**
 * Führt `fn` mit einem `AbortSignal` aus, das Ctrl-C (`SIGINT`) und das Stopp-Signal einer
 * Unit (`SIGTERM`) auslösen; die Listener sind danach wieder entfernt. Der Grund des Abbruchs ist
 * `commandAborted()`, den `run` wie Ctrl-C behandelt.
 */
export async function withAbort<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort(commandAborted());
  process.on('SIGINT', abort);
  process.on('SIGTERM', abort);
  try {
    return await fn(controller.signal);
  } finally {
    process.removeListener('SIGINT', abort);
    process.removeListener('SIGTERM', abort);
  }
}

type StartOpts = {
  project?: string;
  sprint?: string;
  issue?: string;
  level?: string;
  workflow?: string;
  target?: string;
  close?: boolean;
  dryRun?: boolean;
};

/** Auftragsargumente aus Positionsargument und Optionen; Werte der Auswahlflags werden geprüft. */
function orderArgs(ref: string | undefined, opts: StartOpts): OrderArgs {
  const { level, target } = opts;
  if (level !== undefined && level !== 'leaf' && level !== 'top') {
    throw new BackeError('validation', m.invalidLevel(level), { hint: m.invalidLevelHint });
  }
  if (target !== undefined && target !== 'default' && target !== 'sprint') {
    throw new BackeError('validation', m.invalidTarget(target), { hint: m.invalidTargetHint });
  }
  return {
    ...(ref === undefined ? {} : { ref }),
    ...(opts.sprint === undefined ? {} : { sprint: opts.sprint }),
    ...(opts.issue === undefined ? {} : { issue: opts.issue }),
    ...(opts.project === undefined ? {} : { project: opts.project }),
    ...(level === undefined ? {} : { level }),
    ...(opts.workflow === undefined ? {} : { workflow: opts.workflow }),
    ...(target === undefined ? {} : { target }),
    ...(opts.close === false ? { close: false } : {}),
  };
}

/** Das Flag je Option, die `start` gegenüber einem laufenden Auftrag ignoriert. */
const OPTION_FLAG: Record<OrderOption, string> = {
  level: '--level',
  workflow: '--workflow',
  target: '--target',
  close: '--no-close',
};

/** Der Hinweis auf ignorierte Optionen; leer, wenn keine. */
function ignoredText(o: StartOutcome): string[] {
  if (o.ignored === undefined) return [];
  return [m.optionsIgnored(o.ignored.map((key) => OPTION_FLAG[key]).join(', '))];
}

/**
 * Der Rest der Textausgabe von `start` nach Vorschau und Fortschritt: was aus dem Auftrag wurde;
 * bei `--dry-run` nur der Hinweis auf ignorierte Optionen.
 */
export function outcomeText(o: StartOutcome, dryRun: boolean): string[] {
  if (dryRun || o.order === undefined) return ignoredText(o);
  const { id, kind, ref } = o.order;
  // Im Vordergrund fertig geworden: Der Bericht hat das Ende schon genannt.
  const finished = o.reports?.some((r) => r.order === id) === true;
  return [
    ...(finished ? [] : [(o.created === true ? m.orderPlaced : m.orderExists)(kind, ref)]),
    ...ignoredText(o),
    ...(o.handedTo === undefined ? [] : [m.handedTo(o.handedTo.host, o.handedTo.pid)]),
  ];
}

function actionsOut(env: CommandEnv, actions: readonly Action[]): void {
  const rows = actions.map(actionRow);
  emit(env, { actions: rows }, () => lines(actionLines(rows)));
}

function actionLines(rows: readonly ActionRow[]): string[] {
  return rows.length === 0
    ? [m.noActions]
    : columns(rows.map((r) => [r.rule, r.action, r.issue ?? r.slot ?? '', r.detail]));
}

/**
 * `backe loop plan`: die Aktionen und, solange die Notbremse greift, eine Zeile, die erklärt,
 * warum nichts startet (`backstube.md §2.6.5`); JSON trägt `paused` immer.
 */
function planOut(env: CommandEnv, plan: PlanResult): void {
  const rows = plan.actions.map(actionRow);
  const parts = pausedParts(plan.paused);
  emit(env, { actions: rows, paused: plan.paused }, () =>
    lines([...actionLines(rows), ...(parts.length === 0 ? [] : [m.dispatchPaused(parts)])]),
  );
}

/** Backlog-Name und Engine-Eingaben aus dem aufgelösten Kontext des Aufrufs. */
async function engineInput(env: CommandEnv) {
  const ctx = await env.context();
  return { ctx, input: { homes: env.homes, env: env.io.env, backlog: ctx.backlog.value } };
}

type DoctorOpts = {
  fix?: boolean;
  reset?: string;
  clear?: boolean;
  discard?: boolean;
  yes?: boolean;
};

/** Ein Issue eines Resets als Zeile: Wechsel des States, Rolle, Reste in `state.db`, Entscheidungen. */
function resetColumns(i: ResetIssue): string[] {
  return [
    i.id,
    i.to === i.from ? i.from : `${i.from} → ${i.to}`,
    i.assignee ?? '-',
    m.resetResidue(i.residue),
    i.cancelled.length === 0 ? '' : m.resetCancels(i.cancelled.join(', ')),
  ];
}

/** Die Vorschau von `doctor --reset` und `--clear` (`backstube.md §2.15`, »Schutz«). */
export function resetPlanLines(plan: ResetPlan): string[] {
  const { runs, jobs } = plan.loose;
  return [
    ...(plan.orders.length === 0 ? [] : [m.resetOrders(plan.orders.join(', '))]),
    ...columns(plan.issues.map(resetColumns)),
    ...(runs + jobs === 0 ? [] : [m.resetLoose(runs, jobs)]),
    ...(plan.issues.length === 0 ? [] : [plan.discard ? m.resetDiscard : m.resetKeep]),
  ];
}

/**
 * `doctor --reset <ziel>` und `--clear`: Vorschau und Frage nur im Terminal und im Text-Modus; mit
 * `--format json` fragt der Befehl nie, wie `start`, und braucht dann `--yes`.
 */
async function doctorReset(
  env: CommandEnv,
  ctx: ResolvedContext,
  opts: DoctorOpts,
  tty: boolean,
): Promise<void> {
  const { runReset } = await loadLoop();
  const ask = opts.yes !== true && tty && env.format === 'text';
  const result = await runReset({
    ctx,
    homes: env.homes,
    env: env.io.env,
    ...(opts.reset === undefined ? {} : { ref: opts.reset }),
    ...(opts.clear === true ? { clear: true } : {}),
    ...(opts.discard === true ? { discard: true } : {}),
    ...(opts.yes === true ? { yes: true } : {}),
    ...(ask
      ? {
          confirm: async (plan: ResetPlan) => {
            env.out(lines(resetPlanLines(plan)));
            return setupAsk(env.io).confirm(m.resetConfirm);
          },
        }
      : {}),
  });
  emit(env, result, () => {
    if (!result.applied) {
      return lines([
        result.issues.length + result.orders.length === 0 ? m.resetNothing : m.resetAborted,
      ]);
    }
    return lines([
      // Mit Frage stand die Vorschau schon da.
      ...(ask ? [] : columns(result.issues.map(resetColumns))),
      ...result.issues.flatMap((i) =>
        (i.branches ?? []).map((b) => m.resetBranch(b.repo, b.branch, b.sha)),
      ),
      m.resetDone(result.issues.length, result.orders.length),
    ]);
  });
}

const section = (title: string, rows: string[]): string[] => [
  title,
  ...(rows.length === 0 ? ['  -'] : rows.map((r) => `  ${r}`)),
];

/**
 * Eine Zeile »Braucht dich« in `loop status`: Issue, Art in der CLI-Sprache, dazu die Entscheidung
 * oder die abgelehnten Anfragen. Den englischen Datentext `reason` zeigt nur `--format json`.
 */
export function attentionColumns(a: LoopState['attention'][number]): string[] {
  if (a.decision !== undefined) {
    return [
      a.issue,
      m.attentionKind(a.kind),
      a.decision,
      a.decision_title ?? '',
      `backe issue decide ${a.decision}`,
    ];
  }
  return [a.issue, m.attentionKind(a.kind), a.commands?.join(', ') ?? ''];
}

/**
 * Eine Zeile »Runs« in `loop status`: Ein Run mit offener Rückfrage nennt das Ende seines
 * Live-Fensters, ein geparkter steht in der CLI-Sprache da (`rueckfragen.md §2.10`).
 */
export function runColumns(r: LoopState['runs'][number]): string[] {
  const status =
    r.asking_until !== undefined
      ? m.askingUntil(r.asking_until)
      : r.status === 'parked'
        ? m.parked
        : r.status;
  return [r.id, r.issue, r.phase, r.slot, status, r.heartbeat_at];
}

/** Eine Zeile »Von der Triage entschieden«: Frage, Antwort oder »ungültig«, Arbeits-Issue, Veto. */
export function triagedColumns(t: LoopState['triaged'][number]): string[] {
  return [
    t.id,
    t.title,
    t.route === 'invalid'
      ? m.triageInvalid
      : [t.chosen, t.chosen_title, t.own]
          .flatMap((x) => (x === undefined ? [] : [[x].flat().join(', ')]))
          .join(' · '),
    t.asked_by === undefined ? '' : m.triageFor(t.asked_by),
    `Veto: backe issue reopen ${t.id}`,
  ];
}

/**
 * Je Repo, das die Backstube selbst angehalten hat (`backstube.md §2.6.3`, »Roter Ziel-Branch«):
 * der Grund, die Datei mit der Ausgabe und der Befehl, der nach dem Beheben fortsetzt.
 */
export function pausedReasonLines(
  queues: readonly Pick<LoopState['queues'][number], 'repo' | 'paused_reason'>[],
): string[] {
  const seen = new Set<string>();
  return queues.flatMap((q) => {
    const r = q.paused_reason;
    if (r === undefined || seen.has(q.repo)) return [];
    seen.add(q.repo);
    return [
      `${q.repo}: ${m.pausedVerifyBase(r.target, r.sha.slice(0, 7))}`,
      `  ${m.pausedLog}: ${r.log}`,
      `  ${m.pausedResume}: backe loop resume --repo ${q.repo}`,
    ];
  });
}

/**
 * Hat die Bremse bei systemischen Harness-Fehlern alles angehalten (`backstube.md §2.6.5`): der
 * Harness, seine Sessions ohne abgeschlossenen Turn und der Befehl, der nach dem Beheben fortsetzt.
 */
export function harnessPauseLines(paused: LoopState['paused']): string[] {
  const h = paused.harness;
  if (h === undefined) return [];
  return [
    `${h.harness}: ${m.pausedHarness(h.runs.length, h.runs.join(', '))}`,
    `  ${m.pausedResume}: backe loop resume`,
  ];
}

/** Die Zeile zur Schicht: UUID, seit wann, bei einer beendeten auch bis wann; ohne Schicht keine. */
export function shiftLines(shift: LoopState['shift']): string[] {
  return shift === undefined ? [] : [m.shift(shift.id, shift.started_at, shift.ended_at)];
}

function statusText(s: LoopState): string {
  const instance = s.instance.running
    ? `${m.running} (${s.instance.host ?? '-'}:${s.instance.pid ?? '-'})`
    : m.stopped;
  const paused = pausedParts(s.paused);
  const head = [
    `${m.instance}: ${instance}, ${m.lastTick}: ${s.instance.last_tick ?? m.never}`,
    ...shiftLines(s.shift),
    ...(paused.length === 0 ? [] : [`${m.paused}: ${paused.join(', ')}`]),
    ...harnessPauseLines(s.paused),
    ...pausedReasonLines(s.queues),
  ];
  return lines([
    ...head,
    ...section(
      m.orders,
      columns(
        s.orders.map((o) => [
          String(o.id),
          o.kind,
          o.ref,
          o.state,
          `${o.open} ${m.open}, ${o.done} ${m.done}`,
        ]),
      ),
    ),
    ...section(
      m.slots,
      columns(
        s.slots.map((x) => [x.handle, x.role, x.issue ?? m.idle, x.phase ?? '', x.run ?? '']),
      ),
    ),
    ...section(m.runs, columns(s.runs.map(runColumns))),
    ...section(
      m.queues,
      columns(
        s.queues.map((q) => [
          `${q.repo}:${q.target}`,
          q.running === undefined ? '' : `${q.running.issue} (${q.running.kind})`,
          q.pending.length === 0
            ? ''
            : `${m.pendingJobs}: ${q.pending.map((j) => `${j.issue} (${j.kind})`).join(', ')}`,
        ]),
      ),
    ),
    ...section(m.attention, columns(s.attention.map(attentionColumns))),
    ...section(m.triaged, columns(s.triaged.map(triagedColumns))),
  ]);
}

const SHORT_SHA = 12;

/** Eine Queue als Block: Kopf mit Repo, Ziel und Pause, dann laufender Job, wartende Jobs und letzter Merge. */
/** Ein Workflow in `loop workflows`: Kopf, eine Zeile je Phase, eine je Prozessfrage. */
function workflowLines(w: WorkflowListing): string[] {
  const phase = (p: WorkflowListing['phases'][number]) => {
    const skills = [...p.skills, ...(p.skills_from === undefined ? [] : [`<${p.skills_from}>`])];
    return `  ${p.name}  ${p.role}  ${p.harness}${skills.length === 0 ? '' : `  ${skills.join(', ')}`}`;
  };
  const choice = (c: WorkflowListing['choices'][number]) => {
    const values = c.values.map((v) =>
      v.skills.length === 0 ? v.key : `${v.key} (${v.skills.join(', ')})`,
    );
    return `  ${m.workflowChoice} ${c.name}: ${c.policy}, default ${c.default}; ${values.join(' / ')}`;
  };
  return [
    `${w.name} (${m.workflowSource(w.source)})  ${m.workflowRepo(w.repo)}  cwd ${w.cwd}`,
    ...w.phases.map(phase),
    ...w.choices.map(choice),
  ];
}

function queueLines(q: LoopState['queues'][number]): string[] {
  const head = `${q.repo}:${q.target}${q.paused ? `  ${m.paused}` : ''}`;
  const running =
    q.running === undefined
      ? m.idle
      : [
          `${q.running.issue} (${q.running.kind})`,
          `${m.queueStep} ${q.running.step ?? '-'}`,
          `${m.queueBase} ${q.running.base_sha?.slice(0, SHORT_SHA) ?? '-'}`,
        ].join(', ');
  const waiting =
    q.pending.length === 0 ? '-' : q.pending.map((j) => `${j.issue} (${j.kind})`).join(', ');
  return [
    head,
    ...pausedReasonLines([q]).map((line) => `  ${line}`),
    `  ${m.running}: ${running}`,
    `  ${m.pendingJobs}: ${waiting}`,
    ...(q.last_merge === undefined
      ? []
      : [
          `  ${m.lastMerge}: ${q.last_merge.issue}, ${q.last_merge.new_sha.slice(0, SHORT_SHA)} (${q.last_merge.updated_at})`,
        ]),
  ];
}

/** Was pausiert ist, als Aufzählung: `all` vorneweg, dann die Repos; leer, wenn nichts. */
function pausedParts(p: { all: boolean; repos: string[] }): string[] {
  return [...(p.all ? [m.pausedAll] : []), ...p.repos];
}

/** `paused: all` / `paused: webapp, api` / `not paused`; `loop status` zeigt dieselbe Aufzählung. */
function pausedText(p: { all: boolean; repos: string[] }): string {
  const parts = pausedParts(p);
  return parts.length === 0 ? m.notPaused : `${m.paused}: ${parts.join(', ')}`;
}

function beforeArg(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^[1-9]\d*$/.test(value)) {
    throw new BackeError('validation', m.invalidBefore(value), { hint: m.invalidBeforeHint });
  }
  return Number(value);
}

export function loopCommands(program: Command, rt: Runtime): void {
  const loop = subcommand(program, 'loop', m.description);

  const targetOptions = (cmd: Command): Command =>
    cmd
      .option(m.projectFlags, m.projectOption)
      .option('--sprint <slug>', m.sprintOption)
      .option('--issue <id>', m.issueOption);

  targetOptions(subcommand(loop, 'start [target]', m.startDescription))
    .option('--level <leaf|top>', m.levelOption)
    .option('--workflow <name>', m.workflowOption)
    .option('--target <default|sprint>', m.targetOption)
    .option('--no-close', m.noCloseOption)
    .option('--dry-run', m.dryRunOption)
    .action(
      action(
        rt,
        async (env, ref: string | undefined, opts: StartOpts) => {
          const { startOrder, previewHold, engineRuntimes } = await loadLoop();
          const args = orderArgs(ref, opts);
          const { ctx, input } = await engineInput(env);
          const runtimes = engineRuntimes(input);
          const outcome = await withAbort((signal) =>
            startOrder({
              ...input,
              ...runtimes,
              ctx,
              args,
              dryRun: opts.dryRun === true,
              ui: startUi(env, previewHold, signal),
              signal,
            }),
          );
          if (env.format === 'json') env.out(json(startOutcomeJson(outcome)));
          else env.out(lines(outcomeText(outcome, opts.dryRun === true)));
        },
        { statusLine: () => false },
      ),
    );

  targetOptions(subcommand(loop, 'stop [target]', m.stopDescription)).action(
    action(
      rt,
      async (env, ref: string | undefined, opts: StartOpts) => {
        const { stopOrder } = await loadLoop();
        const { ctx, input } = await engineInput(env);
        const order = await stopOrder({
          homes: input.homes,
          backlog: input.backlog,
          ctx,
          args: orderArgs(ref, opts),
        });
        emit(env, { order }, () => lines([m.orderStopped(order.kind, order.ref)]));
      },
      { statusLine: () => false },
    ),
  );

  subcommand(loop, 'run', m.runDescription).action(
    action(
      rt,
      async (env) => {
        const { runService, engineRuntimes } = await loadLoop();
        const { input } = await engineInput(env);
        const runtimes = engineRuntimes(input);
        await withAbort((signal) =>
          runService({ ...input, ...runtimes, ui: { showTick: (r) => showTick(env, r) }, signal }),
        );
      },
      { statusLine: () => false },
    ),
  );

  subcommand(loop, 'init', m.initDescription).action(
    action(
      rt,
      async (env) => {
        if (!(env.io.stdinIsTTY && env.io.isTTY)) {
          throw new BackeError('usage', m.initNoTerminal, { hint: m.initNoTerminalHint });
        }
        const { runSetup } = await loadLoop();
        const { ctx } = await engineInput(env);
        const { steps } = await runSetup({
          ctx,
          homes: env.homes,
          repos: [],
          ask: setupAsk(env.io),
          report: (step) => showSetup(env, step),
        });
        if (env.format === 'json') env.out(json({ steps }));
      },
      { statusLine: () => false },
    ),
  );

  subcommand(loop, 'doctor', m.doctorDescription)
    .option('--fix', m.doctorFixOption)
    .option('--reset <target>', m.doctorResetOption)
    .option('--clear', m.doctorClearOption)
    .option('--discard', m.doctorDiscardOption)
    .option('--yes', m.doctorYesOption)
    .action(
      action(
        rt,
        async (env, opts: DoctorOpts) => {
          const resetting = opts.reset !== undefined || opts.clear === true;
          if (resetting && opts.fix === true) throw new BackeError('usage', m.doctorResetWithFix);
          for (const flag of ['discard', 'yes'] as const) {
            if (opts[flag] === true && !resetting) {
              throw new BackeError('usage', m.doctorResetOnly(`--${flag}`));
            }
          }
          const { ctx } = await engineInput(env);
          // Gefragt wird nur im Terminal; ohne `confirm` lehnt `--fix` mit `usage` ab.
          const tty = env.io.stdinIsTTY && env.io.isTTY;
          if (resetting) {
            await doctorReset(env, ctx, opts, tty);
            return;
          }
          const { runLoopDoctor } = await loadLoop();
          const checks = await runLoopDoctor({
            ctx,
            homes: env.homes,
            env: env.io.env,
            ...(opts.fix === true ? { fix: true } : {}),
            ...(opts.fix === true && tty ? { confirm: setupAsk(env.io).confirm } : {}),
          });
          emit(
            env,
            {
              checks: checks.map(({ id, status, detail, hint }) => ({ id, status, detail, hint })),
            },
            () => lines(checkLines(checks)),
          );
          const failure = doctorFailure(checks);
          if (failure !== undefined) throw failure;
        },
        { statusLine: () => false },
      ),
    );

  subcommand(loop, 'plan', m.planDescription).action(
    action(
      rt,
      async (env) => {
        const { planOnce } = await loadLoop();
        const { input } = await engineInput(env);
        planOut(env, await planOnce(input));
      },
      { statusLine: () => false },
    ),
  );

  subcommand(loop, 'tick', m.tickDescription).action(
    action(
      rt,
      async (env) => {
        const { startEngine, engineRuntimes, tickOnce } = await loadLoop();
        const { input } = await engineInput(env);
        const engine = await startEngine({ ...input, ...engineRuntimes(input) });
        // Die Aktionen stehen vor dem Warten auf die Sessions in der Ausgabe, auch wenn Cron
        // `tick` danach abbricht; Ctrl-C beendet die Sessions wie bisher.
        await withAbort((signal) =>
          tickOnce(engine, { signal, onPass: (r) => actionsOut(env, r.actions) }),
        );
      },
      { statusLine: () => false },
    ),
  );

  subcommand(loop, 'status', m.statusDescription).action(
    action(
      rt,
      async (env) => {
        const { readLoopState } = await loadLoop();
        const { ctx, input } = await engineInput(env);
        const state = await readLoopState({ homes: input.homes, backlog: input.backlog, ctx });
        if (state === undefined) {
          throw new BackeError('not_found', m.noConfig(input.backlog), { hint: m.noConfigHint });
        }
        emit(env, state, () => statusText(state));
      },
      { read: true, statusLine: () => false },
    ),
  );

  subcommand(loop, 'queue', m.queueDescription)
    .option('--repo <name>', m.queueRepoOption)
    .action(
      action(
        rt,
        async (env, opts: { repo?: string }) => {
          const { readQueues } = await loadLoop();
          const { input } = await engineInput(env);
          const queues = await readQueues({
            homes: input.homes,
            backlog: input.backlog,
            ...(opts.repo === undefined ? {} : { repo: opts.repo }),
          });
          emit(env, { queues }, () =>
            lines(queues.length === 0 ? [m.noQueues] : queues.flatMap(queueLines)),
          );
        },
        { read: true, statusLine: () => false },
      ),
    );

  subcommand(loop, 'workflows', m.workflowsDescription).action(
    action(
      rt,
      async (env) => {
        const { listWorkflows, loopConfigOrPreview } = await loadLoop();
        const { ctx, input } = await engineInput(env);
        const workflows = listWorkflows(await loopConfigOrPreview(ctx, input.homes, input.backlog));
        emit(env, { workflows }, () => lines(workflows.flatMap(workflowLines)));
      },
      { read: true, statusLine: () => false },
    ),
  );

  for (const [name, pause, description] of [
    ['pause', true, m.pauseDescription],
    ['resume', false, m.resumeDescription],
  ] as const) {
    subcommand(loop, name, description)
      .option('--repo <name>', m.pauseRepoOption)
      .action(
        action(
          rt,
          async (env, opts: { repo?: string }) => {
            const { setPaused } = await loadLoop();
            const { input } = await engineInput(env);
            const result = await setPaused({
              homes: input.homes,
              backlog: input.backlog,
              pause,
              ...(opts.repo === undefined ? {} : { repo: opts.repo }),
            });
            emit(env, result, () => pausedText(result.paused));
          },
          { statusLine: () => false },
        ),
      );
  }

  subcommand(loop, 'guard', m.guardDescription)
    .requiredOption('--mode <mode>', m.guardModeOption)
    .option('--run <id>', m.guardRunOption)
    .action(
      action(
        rt,
        async (env, opts: { mode: 'worktree' | 'repo' | 'scratch'; run?: string }) => {
          const { guard, guardBlockedText } = await loadLoop();
          // Nur Exit 2 verhindert den Aufruf, und der Agent bekommt den Grund von stderr
          // (`backstube.md §2.11.2`). Darum endet auch jeder Fehler der Prüfung selbst mit
          // `validation`: Ein Hook, der nicht prüfen kann, sperrt.
          const result = await (async () => {
            const { input } = await engineInput(env);
            return guard({
              homes: input.homes,
              backlog: input.backlog,
              mode: opts.mode,
              ...(opts.run === undefined ? {} : { run: opts.run }),
              hook: await text('-', env.io, env.stdin),
            });
          })().catch((error: unknown) => {
            throw new BackeError(
              'validation',
              error instanceof Error ? error.message : String(error),
            );
          });
          if (result.blocked !== undefined) {
            throw new BackeError('validation', guardBlockedText(result.blocked));
          }
        },
        // Ohne `read`: Der Hook läuft vor jedem Shell-Aufruf und braucht keinen frischen Backlog.
        { statusLine: () => false },
      ),
    );

  subcommand(loop, 'revert <id>', m.revertDescription)
    .option('--cascade', m.cascadeOption)
    .action(
      action(
        rt,
        async (env, id: string, opts: { cascade?: boolean }) => {
          const { requestRevert } = await loadLoop();
          const { input } = await engineInput(env);
          const result = await requestRevert({
            homes: input.homes,
            env: input.env,
            backlog: input.backlog,
            issue: id,
            cascade: opts.cascade === true,
          });
          // Ohne `--cascade` revertiert die Backstube nichts, woran erledigte Issues hängen
          // (backstube.md §2.6.5): Fehler `validation` mit den Abhängigen.
          if ('dependents' in result) {
            throw new BackeError(
              'validation',
              m.revertDependents(id, result.dependents.join(', ')),
              { hint: m.revertCascadeHint(id), details: { dependents: result.dependents } },
            );
          }
          emit(env, result, () => lines(result.jobs.map((j) => m.revertQueued(j.issue, j.id))));
        },
        { statusLine: () => false },
      ),
    );

  subcommand(loop, 'log <id>', m.logDescription)
    .option('--limit <n>', m.limitOption)
    .option('--before <id>', m.beforeOption)
    .action(
      action(
        rt,
        async (env, id: string, opts: LogOpts) => {
          const { readJournalPage } = await loadLoop();
          const { input } = await engineInput(env);
          const limit = limitArg(opts.limit);
          const before = beforeArg(opts.before);
          const page = readJournalPage({
            homes: input.homes,
            backlog: input.backlog,
            issue: id,
            ...(before === undefined ? {} : { before }),
            ...(limit === undefined ? {} : { limit }),
          });
          if (env.format === 'json') {
            env.out(json(page));
            return;
          }
          env.out(
            page.events.length === 0
              ? lines([m.noEvents])
              : lines(
                  columns(
                    page.events.map((e) => [
                      e.created_at,
                      e.action,
                      e.rule,
                      e.status,
                      logDetail(e),
                    ]),
                  ),
                ),
          );
          if (page.next_before !== undefined) {
            env.io.stderr(renderHints([`backe loop log ${id} --before ${page.next_before}`]));
          }
        },
        { statusLine: () => false },
      ),
    );
}
