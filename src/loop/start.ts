/**
 * `backe loop start`, `run` und `stop` nach `backstube.md §2.3.1`: Einrichtung beim ersten Start
 * (`backstube.md §2.3.2`), Vorschau mit Rückfrage bei Hindernissen, Auftrag in `state.db`, dann
 * Übergabe an eine laufende Instanz oder die Schleife im Vordergrund. Fragen darf `start` nur,
 * wenn `ui.tty` es sagt; sonst richtet nichts ein und fragt nichts.
 */
import { existsSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type { LockOptions } from '../context/lock.ts';
import type { Homes } from '../context/paths.ts';
import { type ResolvedContext, requireUser } from '../context/resolve.ts';
import { BackeError } from '../core/errors.ts';
import { openSnapshot } from '../services/read.ts';
import { locateRepo } from '../services/repo-local.ts';
import type { WatchFn } from '../services/watch.ts';
import { type LoopConfig, LoopConfigSchema, readLoopConfig } from './config.ts';
import {
  hasKvTable,
  isCorrupt,
  openMemoryStateDb,
  openStateDb,
  openStateDbReadOnly,
} from './db/open.ts';
import {
  kvSet,
  listMergeJobs,
  listOrders,
  listRuns,
  OPEN_JOB,
  type OrderRow,
  RECONSTRUCT_KEY,
} from './db/tables.ts';
import { type Engine, type EngineInput, startEngine, type TickResult } from './engine.ts';
import { type InstanceStatus, instanceStatus, NO_INSTANCE } from './instance.ts';
import {
  ignoredOptions,
  liveOrder,
  type OrderArgs,
  type OrderOption,
  type OrderTarget,
  placeOrder,
  resolveOrderTarget,
  withdrawOrder,
} from './orders.ts';
import { loopPaths } from './paths.ts';
import { buildPreview, type Preview } from './preview.ts';
import { runLoop } from './run-loop.ts';
import { missingRepos, runSetup, type SetupAsk, type SetupStep } from './setup.ts';
import { readPaused } from './snapshot.ts';
import { m } from './start.messages.ts';
import { resolveWorkflows } from './workflows.ts';

export type StartUi = SetupAsk & {
  /**
   * Fragen sind möglich: Ein Terminal ist da (`io.stdinIsTTY && io.isTTY`), und die Ausgabe ist
   * Text. Nur dann richtet `start` ein und fragt bei Hindernissen nach.
   */
  tty: boolean;
  showPreview(p: Preview): void;
  showSetup(s: SetupStep): void;
  showTick(r: TickResult): void;
};

/** Testhaken der Schleife: Ersatz für `fs.watch` der Nachbar-Watch (`runLoop`). */
export type LoopHooks = { watch?: WatchFn };

export type StartInput = EngineInput &
  LoopHooks & {
    ctx: ResolvedContext;
    args: OrderArgs;
    dryRun: boolean;
    yes: boolean;
    ui: StartUi;
    signal: AbortSignal;
  };

/**
 * `order` ist der Auftrag, wie `start` ihn angenommen oder vorgefunden hat (`created: false`);
 * `handedTo` die laufende Instanz, die ihn übernimmt. Ohne `order` blieb es bei der Vorschau.
 * Läuft für das Ziel schon ein Auftrag, zeigt die Vorschau ihn, auch bei `dryRun`.
 */
export type StartOutcome = {
  preview: Preview;
  order?: OrderRow;
  created?: boolean;
  handedTo?: { host: string; pid: number };
  setup?: SetupStep[];
  /** Angegebene Optionen, die vom laufenden Auftrag des Ziels abweichen und darum nicht gelten. */
  ignored?: OrderOption[];
};

export type ServiceInput = EngineInput &
  LoopHooks & { ui: Pick<StartUi, 'showTick'>; signal: AbortSignal };

/** Ein unbekannter `--workflow` ist ein Bedienfehler, kein Hindernis: Er beträfe jedes Issue. */
function checkWorkflow(cfg: LoopConfig, workflow: string | undefined): void {
  const known = [...resolveWorkflows(cfg).keys()];
  if (workflow === undefined || known.includes(workflow)) return;
  throw new BackeError('usage', m.unknownWorkflow(workflow, known.join(', ')), {
    hint: m.unknownWorkflowHint,
  });
}

/** Die Zeile, die `placeOrder` anlegen würde, ohne sie zu schreiben: Grundlage der Vorschau. */
function draftOrder(target: OrderTarget, args: OrderArgs, at: Date): OrderRow {
  return {
    id: 0,
    kind: target.kind,
    ref: target.ref,
    level: args.level ?? null,
    workflow: args.workflow ?? null,
    target: args.target ?? null,
    close: args.close === false ? 0 : 1,
    state: 'active',
    created_at: at.toISOString(),
    ended_at: null,
  };
}

type PreviewState = { paused: Preview['paused']; live?: OrderRow };

const NOTHING: PreviewState = { paused: { all: false, repos: [] } };

/**
 * Was die Vorschau aus `state.db` liest, ohne sie anzulegen: den Stand der Notbremse und den
 * laufenden Auftrag des Ziels, falls es einen gibt. Ohne Datei und in einer leeren Datenbank ohne
 * Schema ist nichts pausiert und kein Auftrag da. Eine kaputte `state.db` zählt ebenso, denn
 * `openStateDb` legt sie beim Annehmen des Auftrags in die Quarantäne und baut sie neu auf
 * (`backstube.md §2.9.4`); die Vorschau bricht daran nicht vorher ab. Welcher Fehler als kaputt
 * gilt, entscheidet dieselbe Prüfung wie dort (`isCorrupt`). Jeder andere Fehler (keine Rechte,
 * gesperrt, ein Verzeichnis am Platz der Datei) bricht ab, statt eine Pause zu verschweigen.
 */
function previewState(stateDb: string, target: OrderTarget): PreviewState {
  try {
    const db = openStateDbReadOnly(stateDb);
    if (db === undefined) return NOTHING;
    try {
      if (!hasKvTable(db)) return NOTHING;
      const live = liveOrder(db, target);
      return { paused: readPaused(db), ...(live === undefined ? {} : { live }) };
    } finally {
      db.close();
    }
  } catch (error) {
    if (!isCorrupt(error)) throw error;
    return NOTHING;
  }
}

/**
 * Ein Repo ohne brauchbaren lokalen Pfad: keiner eingetragen oder er fehlt (`not_found`), er lässt
 * sich nicht auflösen (`validation`), oder schon das Nachsehen scheitert, etwa ohne Suchrecht im
 * Elternverzeichnis (ein Dateisystemfehler mit dem Pfad in `details`).
 */
function notLocal(error: unknown): boolean {
  if (!(error instanceof BackeError)) return false;
  if (error.code === 'not_found' || error.code === 'validation') return true;
  const path = (error.details as { path?: unknown } | undefined)?.path;
  return error.code === 'unexpected' && typeof path === 'string';
}

/** Die Repos eines Auftrags: die Haupt-Repos seiner offenen Issues, ohne `@ref`, ohne Doppelte. */
function orderRepos(p: Preview): string[] {
  const names = p.items.flatMap((i) => (i.repo === undefined ? [] : [i.repo.split('@')[0]]));
  return [...new Set(names as string[])];
}

/**
 * Lokaler Pfad je Repo über `locateRepo`; ein Repo ohne brauchbaren Pfad (`notLocal`) fehlt und
 * ist ein Hindernis.
 */
async function localPaths(
  ctx: ResolvedContext,
  repos: readonly string[],
): Promise<Map<string, string>> {
  const local = new Map<string, string>();
  for (const name of repos) {
    try {
      local.set(name, (await locateRepo(ctx, name)).path);
    } catch (error) {
      if (!notLocal(error)) throw error;
    }
  }
  return local;
}

/**
 * Darf `start` im Vordergrund enden? Erst wenn kein Auftrag mehr `active` oder `stuck` ist, kein
 * Run mehr auf `running` steht und kein Merge-Job mehr offen ist: Nach `stop` enden laufende
 * Phasen und Merge-Jobs regulär (`backstube.md §2.3.1`), und das Ende der Schleife beendete sonst
 * ihre Sessions.
 */
function foregroundDone(db: DatabaseSync): boolean {
  return (
    listOrders(db, { state: ['active', 'stuck'] }).length === 0 &&
    listRuns(db, { status: ['running'] }).length === 0 &&
    listMergeJobs(db, { status: [...OPEN_JOB] }).length === 0
  );
}

/**
 * Die Schleife der gestarteten Engine, bis `signal` abbricht oder `done` nach einem Tick passt;
 * jeder Tick geht an `showTick`. Die Engine stoppt `runLoop` am Ende.
 */
async function loop(
  engine: Engine,
  input: ServiceInput,
  done: (db: DatabaseSync) => boolean,
): Promise<void> {
  await runLoop(engine, {
    signal: input.signal,
    ...(input.watch === undefined ? {} : { watch: input.watch }),
    until: (result) => {
      input.ui.showTick(result);
      return done(engine.deps.db);
    },
  });
}

/**
 * `backe loop start`. Ablauf: Ziel auflösen, `--workflow` prüfen, bei fehlender Config oder neuen
 * Repos einrichten (nur mit `ui.tty`, nie bei `dryRun`), Vorschau zeigen, bei Hindernissen
 * nachfragen (`yes` nimmt an; ohne `ui.tty` ist es `usage`), Auftrag ablegen; ist `signal` bis
 * dahin abgebrochen, wirft `start` dessen `AbortError`, und kein Auftrag entsteht. Läuft eine
 * Instanz, auch eine, die erst nach der Prüfung startet, übernimmt sie ihn; sonst läuft die
 * Schleife im Vordergrund, bis `foregroundDone` passt oder `signal` abbricht. Die Datenbank ist
 * nur für Vorschau, Instanz-Prüfung und Auftrag offen, nicht während der Schleife.
 */
export async function startOrder(input: StartInput): Promise<StartOutcome> {
  const { ctx, args, ui } = input;
  const now = input.now ?? (() => new Date());
  const paths = loopPaths(input.homes, input.backlog);
  const { snapshot } = await openSnapshot(ctx);
  const target = resolveOrderTarget(ctx, snapshot, args);

  const stored = await readLoopConfig(paths.config);
  if (stored === undefined && !input.dryRun && !ui.tty) {
    throw new BackeError('usage', m.noConfigNoTerminal(paths.config), { hint: m.noConfigHint });
  }
  // Ohne Config rechnet die Vorschau mit den Defaults; die Einrichtung ändert keine Workflows.
  let cfg = stored ?? LoopConfigSchema.parse({ human: requireUser(ctx) });
  checkWorkflow(cfg, args.workflow);

  // Läuft für das Ziel schon ein Auftrag, bleibt er, wie er ist: Die Vorschau rechnet mit ihm.
  const { paused, live } = previewState(paths.stateDb, target);
  const basis = live ?? draftOrder(target, args, now());
  const repos = orderRepos(buildPreview({ ctx, snapshot, cfg, order: basis, local: new Map() }));
  let setup: SetupStep[] | undefined;
  const needsSetup = stored === undefined || missingRepos(stored, repos).length > 0;
  if (needsSetup && !input.dryRun && ui.tty) {
    const report = (s: SetupStep) => ui.showSetup(s);
    ({ config: cfg, steps: setup } = await runSetup({
      ctx,
      homes: input.homes,
      repos,
      ask: ui,
      report,
      ...(input.sync === undefined ? {} : { sync: input.sync }),
    }));
    // Ctrl-C außerhalb einer Frage bricht nur das Signal ab; die Einrichtung endet regulär.
    input.signal.throwIfAborted();
  }

  const local = await localPaths(ctx, repos);
  const preview = buildPreview({ ctx, snapshot, cfg, order: basis, local, paused });
  ui.showPreview(preview);
  const shown: StartOutcome = setup === undefined ? { preview } : { preview, setup };
  if (input.dryRun) return { ...shown, ...ignoredBy(live, args) };
  if (preview.obstacles > 0 && !input.yes) {
    if (!ui.tty) {
      throw new BackeError('usage', m.obstaclesNoTerminal(preview.obstacles), {
        hint: m.obstaclesNoTerminalHint,
      });
    }
    if (!(await ui.confirm(m.confirmObstacles(preview.obstacles)))) return shown;
  }

  input.signal.throwIfAborted();
  const { placed, instance } = admit(paths.stateDb, target, args, now, input.lock);
  const outcome: StartOutcome = {
    ...shown,
    ...placed,
    ...(placed.created ? {} : ignoredBy(placed.order, args)),
  };
  if (instance.running) return { ...outcome, handedTo: { host: instance.host, pid: instance.pid } };

  let engine: Engine;
  try {
    engine = await startEngine(input);
  } catch (error) {
    // Eine Instanz, die nach der Prüfung startete, übernimmt den schon angenommenen Auftrag.
    const late = isConflict(error) ? lateInstance(paths.stateDb, input.lock) : NO_INSTANCE;
    if (!late.running) throw error;
    return { ...outcome, handedTo: { host: late.host, pid: late.pid } };
  }
  await loop(engine, input, foregroundDone);
  return outcome;
}

/** `ignored` für das Ergebnis, sofern `args` vom laufenden Auftrag abweicht. */
function ignoredBy(live: OrderRow | undefined, args: OrderArgs): Pick<StartOutcome, 'ignored'> {
  const ignored = live === undefined ? [] : ignoredOptions(live, args);
  return ignored.length === 0 ? {} : { ignored };
}

/**
 * Nimmt den Auftrag an: Instanz-Prüfung und `placeOrder` laufen unter der Schreibsperre
 * (`BEGIN IMMEDIATE`), damit zwei gleichzeitige `start` für dasselbe Ziel nicht beide keinen
 * laufenden Auftrag sehen und zwei anlegen.
 */
function admit(
  stateDb: string,
  target: OrderTarget,
  args: OrderArgs,
  now: () => Date,
  lock: LockOptions | undefined,
): { placed: { order: OrderRow; created: boolean }; instance: InstanceStatus } {
  const { db, fresh } = openStateDb(stateDb);
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      // Wie `startEngine`: Eine neu angelegte `state.db` verlangt die Rekonstruktion der Runs
      // (`backstube.md §2.9.4`); sonst sähe die Engine danach eine vorhandene Datei und ließe
      // sie aus.
      if (fresh) kvSet(db, RECONSTRUCT_KEY, '1');
      const instance = instanceStatus(db, lock);
      const placed = placeOrder(db, target, args, now());
      db.exec('COMMIT');
      return { placed, instance };
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } finally {
    db.close();
  }
}

const isConflict = (error: unknown): boolean =>
  error instanceof BackeError && error.code === 'conflict';

/** Läuft jetzt eine Instanz? Nur lesend; ohne `state.db` keine. */
function lateInstance(stateDb: string, lock: LockOptions | undefined): InstanceStatus {
  const db = openStateDbReadOnly(stateDb);
  if (db === undefined) return NO_INSTANCE;
  try {
    return instanceStatus(db, lock);
  } finally {
    db.close();
  }
}

/**
 * `backe loop run`: die Schleife, bis `signal` abbricht, auch ohne Aufträge. Ohne Config ist es
 * `usage` mit dem Hinweis auf `backe loop init`, denn `run` richtet nie ein
 * (`backstube.md §2.3.2`).
 */
export async function runService(input: ServiceInput): Promise<void> {
  const paths = loopPaths(input.homes, input.backlog);
  if ((await readLoopConfig(paths.config)) === undefined) {
    throw new BackeError('usage', m.notSetUp(paths.config), { hint: m.noConfigHint });
  }
  await loop(await startEngine(input), input, () => false);
}

/**
 * `backe loop stop`: zieht den laufenden Auftrag des Ziels zurück (ohne Ziel der Sprint des
 * Kontexts). Laufende Phasen und Merge-Jobs bleiben unberührt und enden regulär. Ohne
 * `state.db` gibt es keinen Auftrag: `not_found` wie bei `withdrawOrder`, und keine Datei entsteht.
 */
export async function stopOrder(input: {
  homes: Homes;
  backlog: string;
  ctx: ResolvedContext;
  args: OrderArgs;
}): Promise<OrderRow> {
  const { snapshot } = await openSnapshot(input.ctx);
  const target = resolveOrderTarget(input.ctx, snapshot, input.args);
  const file = loopPaths(input.homes, input.backlog).stateDb;
  const db = existsSync(file) ? openStateDb(file).db : openMemoryStateDb();
  try {
    return withdrawOrder(db, target);
  } finally {
    db.close();
  }
}
