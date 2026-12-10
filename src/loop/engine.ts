/**
 * Die Engine der Backstube: Start mit Instanz und Wiederaufnahme (`backstube.md §2.9.1`,
 * §2.9.4), der Tick aus §2.9.3 Punkt 1–4 und das Ende, mit dem die Worker-Sessions enden
 * (§2.3.1 »Vordergrund oder Dienst«). Wann getickt wird, entscheidet der Aufrufer.
 */
import { hostname } from 'node:os';
import type { DatabaseSync } from 'node:sqlite';
import type { LockOptions } from '../context/lock.ts';
import type { Env, Homes } from '../context/paths.ts';
import { type ResolvedContext, resolveContext } from '../context/resolve.ts';
import { BackeError } from '../core/errors.ts';
import type { Issue } from '../core/schemas.ts';
import type { ClaimDeps } from '../services/claim.ts';
import { openSnapshot } from '../services/read.ts';
import { syncNow } from '../services/sync.ts';
import { ensureWorkingCopy } from '../services/working-copy.ts';
import type { Action } from './actions.ts';
import { intakeQuestions } from './ask-intake.ts';
import { type LoopConfig, readLoopConfig } from './config.ts';
import { openMemoryCopy, openMemoryStateDb, openStateDb, openStateDbReadOnly } from './db/open.ts';
import {
  getRun,
  insertRun,
  kvDelete,
  kvGet,
  kvIncr,
  kvSet,
  listMergeJobs,
  listRuns,
  RECONSTRUCT_KEY,
  type RunInsert,
  updateMergeJob,
  updateRun,
} from './db/tables.ts';
import { m } from './engine.messages.ts';
import { backgroundJobs, type EngineDeps, executeAction } from './execute.ts';
import { harnessTurned } from './harness-brake.ts';
import { acquireInstance, instanceStatus, releaseInstance } from './instance.ts';
import { journalEvent, journaled, journalFailed } from './journal.ts';
import { createNotifier } from './notify.ts';
import type { OrderReport } from './order-end.ts';
import { type LoopPaths, loopPaths } from './paths.ts';
import { planTick } from './plan.ts';
import { reap, reaperMemory } from './reaper.ts';
import { identityOf, isHeld } from './rules/shared.ts';
import type {
  AskForm,
  HarnessRuntime,
  RuntimeEvent,
  Runtimes,
  SpawnSpec,
} from './runtime/types.ts';
import { defaultBackeCommand } from './session.ts';
import { closeShiftIfIdle, recordShift, shiftIssues } from './shift.ts';
import { buildSnapshot, type LoopSnapshot } from './snapshot.ts';
import { loopWorkdirs } from './workdirs.ts';
import { backstubeView, resolveStart, resolveWorkflows, type WorkflowDef } from './workflows.ts';

/**
 * Ergebnis eines Ticks. `again`: Der Tick hat eine Session beendet, einen Run geschlossen, einen
 * Fehlversuch gebucht (Absturz, Timeout), ein Issue fortgesetzt oder eine Frage der Triage an den
 * Menschen gegeben oder erledigt (Eskalation, Veto, verwaiste Frage); die Folgephase oder die
 * Meldung startet erst im nächsten Tick (Regel 3.1, §2.3.4), der darum gleich folgen soll.
 */
/**
 * `actions` sind die geplanten Aktionen eines Ticks, `done` die, die gewirkt haben: ohne
 * übersprungene wie einen Claim ohne Kandidaten, mit dem Start, den ein Claim mitbringt.
 */
export type TickResult = { tick: number; actions: Action[]; done: Action[]; again: boolean };

/** `dispatch: false`: Der Tick startet keine Session (Default `true`). */
export type TickOptions = { dispatch?: boolean };

export type Engine = {
  deps: EngineDeps;
  /**
   * Ab Beginn von `stop()` tut ein Tick nichts mehr: keine Aktionen, `tick` bleibt stehen. Mit
   * `dispatch: false` plant der Tick wie unter der Notbremse (§2.6.5) ohne die Regeln 3.1, 3.2 und
   * die Neustarts nach 2.8, nur im Speicher; Reconcile samt 2.3 und 2.7 läuft.
   */
  tick(opts?: TickOptions): Promise<TickResult>;
  /**
   * Meldet die Exit-Listener ab, wartet laufende Ticks ab, bricht laufende Merge-Jobs ab und wartet
   * auf sie (ein Job endet so vor dem Veröffentlichen auf `pending`; bliebe einer auf `running`,
   * stellt ihn der nächste Start zurück), beendet die lebenden Sessions (ihre Runs bleiben
   * `running`) und gibt die Instanz frei.
   */
  stop(): Promise<void>;
  /** Wartet, bis kein Merge-Job dieser Engine mehr läuft, auch keiner, der währenddessen startet. */
  jobs(): Promise<void>;
  /**
   * Meldet das reguläre Ende eines Merge-Jobs (`backstube.md §2.9.3`, »ein Ereignis der Backstube
   * selbst«); `runLoop` nimmt es als Weckruf. Liefert die Abmeldung.
   */
  onJobEnd(listener: () => void): () => void;
  /**
   * Meldet das Ende einer Session aus einer der Runtimes. Der Listener schließt nichts: Das
   * Schließen des Runs ist Sache von Regel 2.2 im nächsten Tick. Liefert die Abmeldung.
   */
  onExit(listener: (handle: string) => void): () => void;
  /**
   * Schreibt ein Ereignis einer Runtime ins Journal (§2.9.2): Regel `runtime`, der Tick, der
   * zuletzt gezählt wurde (vor dem ersten der gespeicherte), Run und Issue. Ist der Run unbekannt,
   * steht seine ID im Payload. Nach `stop` verworfen, ohne Fehler.
   */
  runtimeEvent(e: RuntimeEvent): void;
  /**
   * Nimmt die Rückfrage einer Session an und schreibt ihre Fragen (`rueckfragen.md §2.3`). Lehnt
   * ab, wenn das nicht geht, auch ab Beginn von `stop`; die Runtime antwortet dann `decline`.
   */
  askQuestions(spec: SpawnSpec, form: AskForm): Promise<void>;
};

/** Baut die Runtimes aus der Config, mit der die Engine startet. */
export type RuntimeFactory = (cfg: LoopConfig) => Runtimes;

export type EngineInput = {
  homes: Homes;
  env: Env;
  backlog: string;
  /**
   * Die Runtimes oder ihre Fabrik. Die Fabrik ruft `startEngine` nach dem Lesen der Config: Beim
   * ersten `start` schreibt erst die Einrichtung `config.jsonc`, und eine Runtime aus einer früher
   * gelesenen Config hätte keinen Harness.
   */
  runtimes: Runtimes | RuntimeFactory;
  now?: () => Date;
  lock?: LockOptions;
  /** Abhängigkeiten der Sync-Runden (Tests: ohne Hintergrundprozess). */
  sync?: ClaimDeps;
  /**
   * Kommando von `backe` für `backe mcp` in den Sessions, erstes Element absolut; Default ist
   * dieser Prozess (`defaultBackeCommand`).
   */
  backeCommand?: string[];
  /**
   * Wird mit der fertigen Engine gerufen, bevor `startEngine` zurückkehrt: Die Runtimes entstehen
   * vor der Engine, ihr `report` braucht `engine.runtimeEvent` als nachgereichte Senke.
   */
  onEngine?: (engine: Engine) => void;
  /** Bericht eines Auftrags, der eben fertig wurde (`backstube.md §2.3.3`). */
  onReport?: (r: OrderReport) => void;
};

export type PlanInput = Omit<EngineInput, 'runtimes' | 'backeCommand'> & {
  runtimes?: Runtimes;
};

/** Ergebnis von `planOnce`: die Aktionen und der Pause-Zustand, gegen den sie geplant wurden. */
export type PlanResult = { actions: Action[]; paused: LoopSnapshot['paused'] };

const REAP_EVERY = 10;

/** `started_at` eines nach Verlust der `state.db` rekonstruierten Runs: früher als jede Instanz. */
const LOST_RUN_STARTED_AT = '1970-01-01T00:00:00.000Z';

const AGAIN: readonly Action['kind'][] = [
  'kill',
  'close_run',
  'book_crash',
  'stall',
  'park',
  'resume',
  'end_triage',
  'escalate_triage',
  'orphan_question',
  'veto',
];

/**
 * Kontexte der Rollen, je Rolle einmal aufgelöst; alle lesen und schreiben in derselben
 * Arbeitskopie des Hosts (backe.md §2.16.1), jede mit ihrer Identität. Der cwd ist `BACKE_HOME`,
 * fern jedem Clone: Sonst bände der Kontext an die Arbeitskopie, in der der Prozess gerade steht.
 * Fehlt die Arbeitskopie noch, legt `ensureWorkingCopy` sie an. Ein Fehlschlag wird nicht gemerkt.
 */
export function roleContexts(
  homes: Homes,
  env: Env,
  backlog: string,
): (role: string) => Promise<ResolvedContext> {
  const cache = new Map<string, Promise<ResolvedContext>>();
  const resolve = (role: string) =>
    resolveContext({ cwd: homes.backeHome, env, flags: { backlog, as: role } });
  return (role) => {
    let ctx = cache.get(role);
    if (ctx === undefined) {
      ctx = (async () => {
        const first = await resolve(role);
        if (first.backlog.root === first.backlog.workingCopy) return first;
        await ensureWorkingCopy(first);
        return resolve(role);
      })();
      cache.set(role, ctx);
      ctx.catch(() => cache.delete(role));
    }
    return ctx;
  };
}

async function loadConfig(paths: LoopPaths): Promise<LoopConfig> {
  const cfg = await readLoopConfig(paths.config);
  if (cfg === undefined) {
    throw new BackeError('not_found', m.noConfig(paths.config), { hint: m.noConfigHint });
  }
  return cfg;
}

function runtimeOf(deps: EngineDeps, harness: string | null): HarnessRuntime | undefined {
  const kind = harness === null ? undefined : deps.cfg.harnesses[harness]?.runtime;
  return kind === undefined ? undefined : deps.runtimes[kind];
}

/**
 * Sync der Arbeitskopie von `backstube` (§2.9.3 Punkt 1). Ein `BackeError` steht im Journal
 * (`recovery`), und es geht mit dem lokalen Stand weiter; alles andere wird geworfen.
 */
async function syncBackstube(deps: EngineDeps): Promise<void> {
  const ctx = await deps.as('backstube');
  try {
    await syncNow(ctx, deps.sync);
  } catch (error) {
    if (!(error instanceof BackeError)) throw error;
    journalFailed(deps.db, { tick: deps.tick, action: 'sync', rule: 'recovery' }, error, deps.now);
  }
}

/** Was die Rekonstruktion braucht; `planOnce` hat keine vollständigen `EngineDeps`. */
type ReconstructDeps = Pick<EngineDeps, 'db' | 'cfg' | 'workflows' | 'as' | 'tick' | 'now'>;

/**
 * Die Run-Zeile eines Issues, dessen Run mit der `state.db` verloren ging: ID aus
 * `backstube.session`, Phase und Identität der aktuellen Phase (bei `role: reviewer` der
 * Reviewer), ohne Handle und mit `started_at` vor jeder Instanz. So startet Regel 2.8 die Phase
 * im ersten Tick neu, ohne einen Fehlversuch zu buchen; Regel 2.3 sähe sonst einen Absturz.
 */
function lostRun(issue: Issue, deps: ReconstructDeps, taken: Set<string>): RunInsert {
  const view = backstubeView(issue);
  const plan = resolveStart(issue, undefined, deps.cfg, deps.workflows);
  const known = 'hold' in plan || 'reset' in plan ? undefined : plan;
  const session = view.session !== undefined && !taken.has(view.session) ? view.session : undefined;
  return {
    ...(session === undefined ? {} : { id: session }),
    issue_id: issue.id as string,
    phase: known?.phase.name ?? view.phase ?? '',
    slot: known === undefined ? (issue.assignee as string) : identityOf(known, issue, deps.cfg),
    harness: known === undefined || known.harness === '' ? null : known.harness,
    // Das Verzeichnis bereitet der Neustart neu vor.
    cwd: '',
    handle: null,
    status: 'running',
    started_at: LOST_RUN_STARTED_AT,
    heartbeat_at: LOST_RUN_STARTED_AT,
  };
}

/**
 * Rekonstruiert `runs` nach einer neu angelegten `state.db` (§2.9.4): je gehaltenem Issue auf
 * `backstube.status: running` ohne Run eine Zeile nach `lostRun`. Aufträge, Fingerprints und
 * Journal sind verloren; `backstube.round` und `backstube.attempts` stehen im Backlog. Liest die
 * Arbeitskopie von `backstube`, wie sie ist; den Sync davor macht der Aufrufer. `planOnce` ruft
 * es auf einer Kopie im Speicher auf.
 */
async function reconstructRuns(deps: ReconstructDeps): Promise<void> {
  const { snapshot } = await openSnapshot(await deps.as('backstube'));
  const known = listRuns(deps.db);
  const taken = new Set(known.map((r) => r.id));
  const withRun = new Set(known.map((r) => r.issue_id));
  for (const [id, stored] of snapshot.issues) {
    const issue = stored.data;
    if (!isHeld(issue, deps.cfg) || backstubeView(issue).status !== 'running') continue;
    if (withRun.has(id)) continue;
    const row = lostRun(issue, deps, taken);
    const entry = {
      tick: deps.tick,
      action: 'reconstruct_run',
      rule: 'recovery',
      issue_id: id,
      payload: row,
    } as const;
    const run = await journaled(deps.db, entry, async () => insertRun(deps.db, row), {
      now: deps.now,
    });
    taken.add(run.id);
  }
}

/**
 * Status, die beim Start zurück auf `pending` gehen: `running` (§2.9.4) und `gated`, den eine
 * `state.db` aus der Zeit der Freigabe je Job noch tragen kann; ihn erzeugt nichts mehr (§3.30).
 */
const REQUEUED: readonly string[] = ['running', 'gated'];

/**
 * Wiederaufnahme nach §2.9.4: Merge-Jobs auf `running` gehen auf `pending`; nach einer neuen
 * `state.db` folgt die Rekonstruktion der Runs. Runs auf `running` gleicht Regel 2.8 ab.
 */
async function recover(deps: EngineDeps): Promise<void> {
  for (const job of listMergeJobs(deps.db).filter((j) => REQUEUED.includes(j.status))) {
    const entry = {
      tick: deps.tick,
      action: 'requeue_job',
      rule: 'recovery',
      payload: { job: job.id },
    } as const;
    await journaled(
      deps.db,
      entry,
      async () => updateMergeJob(deps.db, job.id, { status: 'pending', step: null }, deps.now()),
      { now: deps.now },
    );
  }
  if (kvGet(deps.db, RECONSTRUCT_KEY) === undefined) return;
  await syncBackstube(deps);
  await reconstructRuns(deps);
  kvDelete(deps.db, RECONSTRUCT_KEY);
}

/** `heartbeat_at` der Runs, deren Session im Snapshot lebte und die noch auf `running` stehen. */
function heartbeat(deps: EngineDeps, live: Set<string>): void {
  const stamp = deps.now().toISOString();
  for (const run of listRuns(deps.db, { status: ['running'] })) {
    if (live.has(run.id)) updateRun(deps.db, run.id, { heartbeat_at: stamp });
  }
}

/**
 * Ein Ereignis einer Runtime als ein Journal-Eintrag (§2.9.2). Die Session-ID aus `session` hält
 * der Run fest, damit eine geparkte Session wieder aufgenommen werden kann (`rueckfragen.md §2.5`).
 */
function journalRuntimeEvent(deps: EngineDeps, e: RuntimeEvent): void {
  const run = getRun(deps.db, e.run);
  const sessionId = (e.payload as { session_id?: unknown } | null)?.session_id;
  if (run !== undefined && e.kind === 'session' && typeof sessionId === 'string') {
    updateRun(deps.db, run.id, { acp_session: sessionId });
  }
  if (run !== undefined && e.kind === 'turn' && e.status === 'succeeded')
    harnessTurned(deps.db, run);
  journalEvent(
    deps.db,
    {
      tick: deps.tick,
      action: e.kind,
      rule: 'runtime',
      ...(run === undefined
        ? { payload: { run: e.run, payload: e.payload } }
        : { run_id: run.id, issue_id: run.issue_id, payload: e.payload }),
    },
    e.status,
    deps.now,
  );
}

/**
 * Die Schicht ist Aufzeichnung, keine Steuerung: Scheitert sie, steht der Fehler im Journal
 * (`recovery`), und der Tick geht weiter (§2.9.3).
 */
function recorded(deps: EngineDeps, action: string, write: () => void): void {
  try {
    write();
  } catch (error) {
    journalFailed(deps.db, { tick: deps.tick, action, rule: 'recovery' }, error, deps.now);
  }
}

/**
 * Ein Tick nach §2.9.3: Sync, Snapshot, Schicht, Plan, Aktionen, Heartbeats, jeder zehnte mit Reaper,
 * am Ende die Prüfung auf Leerlauf. Die Schicht schreibt der Tick nur fort; `planTick` sieht sie nie.
 */
async function runTick(deps: EngineDeps, opts: TickOptions = {}): Promise<TickResult> {
  const tick = kvIncr(deps.db, 'tick');
  deps.tick = tick;
  await syncBackstube(deps);
  const built = await buildSnapshot(deps, tick);
  recorded(deps, 'record_shift', () => recordShift(deps.db, shiftIssues(built), deps.now()));
  // Ohne Dispatch wie unter der Notbremse, aber nur für diesen Tick: `kv` bleibt unberührt.
  const snapshot =
    opts.dispatch === false ? { ...built, paused: { ...built.paused, all: true } } : built;
  const actions = planTick(snapshot, { now: deps.now(), cfg: deps.cfg, workflows: deps.workflows });
  let again = false;
  const done: Action[] = [];
  for (const a of actions) {
    if ((await executeAction(a, deps, done)) && AGAIN.includes(a.kind)) again = true;
  }
  heartbeat(deps, snapshot.live);
  if (tick % REAP_EVERY === 0) await reap(deps);
  kvSet(deps.db, 'last_tick', deps.now().toISOString());
  recorded(deps, 'close_shift', () => closeShiftIfIdle(deps.db, deps.now()));
  return { tick, actions, done, again };
}

function releaseAndClose(db: DatabaseSync): void {
  releaseInstance(db, process.pid);
  db.close();
}

/**
 * Beendet die Sessions der laufenden Runs; die Runs bleiben `running` für Regel 2.8 des nächsten
 * Starts. Ohne Vorab-Prüfung per `alive`: `kill` prüft selbst, und eine Gruppe, deren Agent schon
 * tot ist, deren Kindprozesse aber leben, gilt für `alive` als beendet und bliebe sonst stehen.
 */
async function killSessions(deps: EngineDeps): Promise<unknown> {
  let first: unknown;
  for (const run of listRuns(deps.db, { status: ['running'] })) {
    const runtime = runtimeOf(deps, run.harness);
    if (run.handle === null || runtime === undefined) continue;
    try {
      await runtime.kill(run.handle);
    } catch (error) {
      first ??= error;
    }
  }
  return first;
}

/**
 * Startet die Engine: Config (fehlt sie, `not_found` mit Hinweis auf `backe loop init`),
 * `state.db`, die Instanz dieses Hosts, Wiederaufnahme und ein Reaper-Lauf. Scheitert etwas nach
 * der Instanz, wird sie wieder freigegeben.
 */
export async function startEngine(input: EngineInput): Promise<Engine> {
  const now = input.now ?? (() => new Date());
  const paths = loopPaths(input.homes, input.backlog);
  const cfg = await loadConfig(paths);
  const workflows: Map<string, WorkflowDef> = resolveWorkflows(cfg);
  const { db, fresh } = openStateDb(paths.stateDb);
  const startedAt = now().toISOString();
  try {
    if (fresh) kvSet(db, RECONSTRUCT_KEY, '1');
    acquireInstance(
      db,
      { host: input.lock?.host ?? hostname(), pid: process.pid, started_at: startedAt },
      input.lock,
    );
  } catch (error) {
    db.close();
    throw error;
  }
  const as = roleContexts(input.homes, input.env, input.backlog);
  const deps: EngineDeps = {
    db,
    cfg,
    runtimes: typeof input.runtimes === 'function' ? input.runtimes(cfg) : input.runtimes,
    as,
    instanceStartedAt: startedAt,
    activeJobs: new Set(),
    jobs: backgroundJobs(),
    paths,
    workdirs: loopWorkdirs({ paths, homes: input.homes, cfg, as }),
    reaper: reaperMemory(),
    workflows,
    now,
    tick: Number(kvGet(db, 'tick') ?? 0),
    ...(input.sync === undefined ? {} : { sync: input.sync }),
    ...(input.onReport === undefined ? {} : { onReport: input.onReport }),
    notify: createNotifier({
      cfg,
      db,
      env: input.env,
      tick: () => deps.tick,
    }),
    backe: {
      command: input.backeCommand ?? defaultBackeCommand(),
      backlog: input.backlog,
      env: input.env,
      backeHome: input.homes.backeHome,
    },
  };
  try {
    await recover(deps);
    await reap(deps);
  } catch (error) {
    releaseAndClose(db);
    throw error;
  }

  const listeners = new Set<() => void>();
  // Laufende Ticks und Eingänge von Rückfragen: `stop` wartet sie ab, bevor die Datenbank schließt.
  const inflight = new Set<Promise<unknown>>();
  let stopped = false;
  let closed = false;
  const engine: Engine = {
    deps,
    tick(opts) {
      if (stopped) return Promise.resolve({ tick: deps.tick, actions: [], done: [], again: false });
      const run = runTick(deps, opts);
      inflight.add(run);
      run.then(
        () => inflight.delete(run),
        () => inflight.delete(run),
      );
      return run;
    },
    async stop() {
      if (stopped) return;
      // Erst abmelden und keine Ticks mehr annehmen, dann beenden: Jedes `kill` meldet ein Ende,
      // und ein dadurch geweckter Tick sähe tote Sessions dieser Instanz und buchte nach Regel 2.3
      // Abstürze, wo die Runs für Regel 2.8 auf `running` bleiben sollen (§2.3.1).
      stopped = true;
      for (const off of [...listeners]) off();
      let failure: unknown;
      try {
        // Ein laufender Tick oder Eingang einer Rückfrage endet noch auf offener Datenbank; seinen
        // Fehler hat sein Aufrufer.
        await Promise.allSettled([...inflight]);
        // Ebenso die Merge-Jobs: abgebrochen enden sie vor dem Veröffentlichen.
        for (const job of deps.jobs.running.values()) job.abort.abort();
        await engine.jobs();
        failure = await killSessions(deps);
        // Bis eine Gruppe, die `SIGTERM` ignoriert, nach der Frist `SIGKILL` bekommen hat: Sonst
        // endete der Prozess (`backe loop tick`) vorher, und sie liefe weiter.
        await Promise.allSettled(Object.values(deps.runtimes).map((r) => r?.drain?.()));
      } finally {
        closed = true;
        releaseAndClose(db);
      }
      if (failure !== undefined) throw failure;
    },
    async jobs() {
      while (deps.jobs.running.size > 0) {
        await Promise.allSettled([...deps.jobs.running.values()].map((j) => j.done));
      }
    },
    onJobEnd(listener) {
      // Je Anmeldung ein eigener Eintrag: Derselbe Listener zweimal angemeldet zählt zweimal.
      const own = () => listener();
      deps.jobs.ended.add(own);
      return () => {
        deps.jobs.ended.delete(own);
      };
    },
    onExit(listener) {
      const offs = Object.values(deps.runtimes).flatMap((r) =>
        r === undefined ? [] : [r.onExit(listener)],
      );
      const off = () => {
        for (const o of offs) o();
        listeners.delete(off);
      };
      listeners.add(off);
      return off;
    },
    runtimeEvent(e) {
      // Bis die Datenbank zu ist, auch während `stop`: Ein `kill` kann noch Ereignisse melden.
      if (!closed) journalRuntimeEvent(deps, e);
    },
    askQuestions(spec, form) {
      if (stopped) return Promise.reject(new BackeError('conflict', 'the loop is stopping'));
      const intake = intakeQuestions(deps, spec, form);
      inflight.add(intake);
      intake.then(
        () => inflight.delete(intake),
        () => inflight.delete(intake),
      );
      return intake.then(() => undefined);
    },
  };
  input.onEngine?.(engine);
  return engine;
}

/**
 * Schritte 1 und 2 aus §2.9.3 für `backe loop plan`: Sync, Snapshot, Plan, ohne Instanz und ohne
 * Ausführung. `state.db` wird nur gelesen. Fehlt sie oder steht ihre Rekonstruktion noch aus,
 * plant es auf einer Datenbank im Speicher (leer bzw. eine Kopie) und rekonstruiert die Runs dort
 * wie ein Start, sonst zeigte es Abstürze nach Regel 2.3 statt der Neustarts nach 2.8. Runs
 * gelten als von einer früheren Instanz, so wie bei einem Start jetzt. Ein `BackeError` im Sync
 * lässt mit dem lokalen Stand weiterplanen. `paused` erklärt, warum ein Dispatch fehlt (§2.6.5).
 */
export async function planOnce(input: PlanInput): Promise<PlanResult> {
  const now = input.now ?? (() => new Date());
  const paths = loopPaths(input.homes, input.backlog);
  const cfg = await loadConfig(paths);
  const workflows = resolveWorkflows(cfg);
  const as = roleContexts(input.homes, input.env, input.backlog);
  try {
    await syncNow(await as('backstube'), input.sync);
  } catch (error) {
    if (!(error instanceof BackeError)) throw error;
  }
  const db = planDb(paths);
  try {
    const at = now();
    const tick = Number(kvGet(db.db, 'tick') ?? 0) + 1;
    if (db.reconstruct) {
      await reconstructRuns({ db: db.db, cfg, workflows, as, tick, now });
    }
    // Läuft eine Instanz, gehören ihre Jobs auf `running` lebenden Strängen; sonst zeigte der Plan
    // für jeden ein `requeue_job` nach Regel 2.9, das die Instanz nie ausführt.
    const activeJobs = instanceStatus(db.db, input.lock).running
      ? new Set(listMergeJobs(db.db, { status: ['running'] }).map((j) => j.id))
      : new Set<number>();
    const snapshot = await buildSnapshot(
      {
        db: db.db,
        cfg,
        runtimes: input.runtimes ?? {},
        as,
        instanceStartedAt: at.toISOString(),
        activeJobs,
      },
      tick,
    );
    return { actions: planTick(snapshot, { now: at, cfg, workflows }), paused: snapshot.paused };
  } finally {
    db.db.close();
  }
}

/**
 * Die Datenbank einer Planung: `state.db` lesend; fehlt sie, eine leere im Speicher, steht ihre
 * Rekonstruktion aus, eine Kopie im Speicher. `reconstruct`: Die Runs sind erst noch aufzubauen.
 */
function planDb(paths: LoopPaths): { db: DatabaseSync; reconstruct: boolean } {
  const file = openStateDbReadOnly(paths.stateDb);
  if (file === undefined) return { db: openMemoryStateDb(), reconstruct: true };
  if (kvGet(file, RECONSTRUCT_KEY) === undefined) return { db: file, reconstruct: false };
  try {
    return { db: openMemoryCopy(file), reconstruct: true };
  } finally {
    file.close();
  }
}
