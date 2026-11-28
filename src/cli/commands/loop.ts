/**
 * `backe loop plan|tick|status|log|pause|resume` (backstube.md §2.13). Die Engine lädt nur per `await import()`
 * aus `src/loop/index.ts`, damit `node:sqlite` in einem eigenen Chunk bleibt (§2.14); Typen
 * kommen per `import type`.
 */
import type { Command } from 'commander';
import { BackeError } from '../../core/errors.ts';
import type { Action, JournalEvent, LoopState, PlanResult } from '../../loop/index.ts';
import { action, type CommandEnv, emit, limitArg, type Runtime, subcommand } from '../options.ts';
import { columns, json, lines, renderHints } from '../output.ts';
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
    case 'sync_slot':
      return { ...base, issue: a.issue, slot: a.slot, detail: '' };
    case 'escalate':
      return { ...base, issue: a.issue, detail: `${a.reason} ${a.count}` };
    case 'resume':
      return { ...base, issue: a.issue, detail: '' };
    case 'stall':
      return { ...base, issue: a.issue, detail: `run ${a.run}` };
    case 'restart':
    case 'start_phase':
      return {
        ...base,
        issue: a.issue,
        slot: a.slot,
        detail: `${a.plan.workflow}/${a.plan.phase.name} (${a.plan.harness})`,
      };
    case 'requeue_job':
      return { ...base, detail: `job ${a.job}` };
    case 'enqueue_merge':
      return { ...base, issue: a.issue, detail: '' };
    case 'hold':
      return { ...base, issue: a.issue, detail: a.reason };
    case 'claim':
      return { ...base, slot: a.slot, detail: `orders ${a.orders.join(',')}` };
  }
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

const section = (title: string, rows: string[]): string[] => [
  title,
  ...(rows.length === 0 ? ['  -'] : rows.map((r) => `  ${r}`)),
];

function statusText(s: LoopState): string {
  const instance = s.instance.running
    ? `${m.running} (${s.instance.host ?? '-'}:${s.instance.pid ?? '-'})`
    : m.stopped;
  const paused = pausedParts(s.paused);
  const head = [
    `${m.instance}: ${instance}, ${m.lastTick}: ${s.instance.last_tick ?? m.never}`,
    ...(paused.length === 0 ? [] : [`${m.paused}: ${paused.join(', ')}`]),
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
    ...section(
      m.runs,
      columns(s.runs.map((r) => [r.id, r.issue, r.phase, r.slot, r.status, r.heartbeat_at])),
    ),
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
    ...section(
      m.attention,
      columns(s.attention.map((a) => [a.issue, m.attentionKind(a.kind), a.reason])),
    ),
  ]);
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
        const { startEngine } = await loadLoop();
        const { input } = await engineInput(env);
        const engine = await startEngine({ ...input, runtimes: {} });
        try {
          actionsOut(env, (await engine.tick()).actions);
        } finally {
          await engine.stop();
        }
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

  for (const [name, pause, description] of [
    ['pause', true, m.pauseDescription],
    ['resume', false, m.resumeDescription],
  ] as const) {
    subcommand(loop, name, description)
      .option('--repo <name>', m.repoOption)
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
