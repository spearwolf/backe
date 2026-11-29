/**
 * `backe loop start`, `run` und `stop` nach `backstube.md §2.3.1`: Einrichtung beim ersten Start
 * (§2.3.2), Vorschau mit Rückfrage bei Hindernissen, Auftrag in `state.db`, dann Übergabe an eine
 * laufende Instanz oder die Schleife im Vordergrund. Ein Terminal gibt es nur, wenn `ui.tty` es
 * sagt; ohne eines richtet nichts ein und fragt nichts.
 */
import { existsSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type { Homes } from '../context/paths.ts';
import { type ResolvedContext, requireWriter } from '../context/resolve.ts';
import { BackeError } from '../core/errors.ts';
import { openSnapshot } from '../services/read.ts';
import { locateRepo } from '../services/repo-local.ts';
import type { WatchFn } from '../services/watch.ts';
import { type LoopConfig, LoopConfigSchema, readLoopConfig } from './config.ts';
import { isCorrupt, openMemoryStateDb, openStateDb } from './db/open.ts';
import {
  kvSet,
  listMergeJobs,
  listOrders,
  listRuns,
  type OrderRow,
  RECONSTRUCT_KEY,
} from './db/tables.ts';
import { type EngineInput, startEngine, type TickResult } from './engine.ts';
import { instanceStatus } from './instance.ts';
import {
  type OrderArgs,
  type OrderTarget,
  placeOrder,
  resolveOrderTarget,
  withdrawOrder,
} from './orders.ts';
import { loopPaths } from './paths.ts';
import { readPausedFile } from './pause.ts';
import { buildPreview, type Preview } from './preview.ts';
import { OPEN_JOB } from './rules/shared.ts';
import { runLoop } from './run-loop.ts';
import { missingRepos, runSetup, type SetupAsk, type SetupStep } from './setup.ts';
import { m } from './start.messages.ts';
import { resolveWorkflows } from './workflows.ts';

export type StartUi = SetupAsk & {
  /** Ein Terminal ist da (`io.stdinIsTTY && io.isTTY`): Einrichtung und Rückfrage sind möglich. */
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
 */
export type StartOutcome = {
  preview: Preview;
  order?: OrderRow;
  created?: boolean;
  handedTo?: { host: string; pid: number };
  setup?: SetupStep[];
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

/**
 * Stand der Notbremse für die Vorschau. Eine kaputte `state.db` zählt als »nichts pausiert«, denn
 * `openStateDb` legt sie beim Annehmen des Auftrags in die Quarantäne und baut sie neu auf
 * (`backstube.md §2.9.4`); die Vorschau bricht daran nicht vorher ab. Welcher Fehler als kaputt
 * gilt, entscheidet dieselbe Prüfung wie dort (`isCorrupt`). Jeder andere Fehler (keine Rechte,
 * gesperrt, ein Verzeichnis am Platz der Datei) bricht ab, statt eine Pause zu verschweigen.
 */
function pausedForPreview(stateDb: string): Preview['paused'] {
  try {
    return readPausedFile(stateDb);
  } catch (error) {
    if (!isCorrupt(error)) throw error;
    return { all: false, repos: [] };
  }
}

/** Die Repos eines Auftrags: die Haupt-Repos seiner offenen Issues, ohne `@ref`, ohne Doppelte. */
function orderRepos(p: Preview): string[] {
  const names = p.items.flatMap((i) => (i.repo === undefined ? [] : [i.repo.split('@')[0]]));
  return [...new Set(names as string[])];
}

/** Lokaler Pfad je Repo über `locateRepo`; ein Repo ohne Pfad fehlt und ist ein Hindernis. */
async function localPaths(
  ctx: ResolvedContext,
  repos: readonly string[],
): Promise<Map<string, string>> {
  const local = new Map<string, string>();
  for (const name of repos) {
    try {
      local.set(name, (await locateRepo(ctx, name)).path);
    } catch (error) {
      if (!(error instanceof BackeError) || error.code !== 'not_found') throw error;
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
 * Engine starten und die Schleife laufen lassen, bis `signal` abbricht oder `done` nach einem
 * Tick passt; jeder Tick geht an `showTick`. Die Engine stoppt `runLoop` am Ende.
 */
async function loop(input: ServiceInput, done: (db: DatabaseSync) => boolean): Promise<void> {
  const engine = await startEngine(input);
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
 * Repos einrichten (nur mit Terminal, nie bei `dryRun`), Vorschau zeigen, bei Hindernissen
 * nachfragen (`yes` nimmt an; ohne Terminal ist es `usage`), Auftrag ablegen; ist `signal` bis
 * dahin abgebrochen, wirft `start` dessen `AbortError`, und kein Auftrag entsteht. Läuft eine
 * Instanz, übernimmt sie ihn; sonst läuft die Schleife im Vordergrund, bis `foregroundDone`
 * passt oder `signal` abbricht. Die Datenbank ist nur für Instanz-Prüfung und
 * Auftrag offen, nicht während der Schleife.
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
  let cfg =
    stored ?? LoopConfigSchema.parse({ human: ctx.user.value ?? requireWriter(ctx).handle });
  checkWorkflow(cfg, args.workflow);

  const draft = draftOrder(target, args, now());
  const repos = orderRepos(buildPreview({ ctx, snapshot, cfg, order: draft, local: new Map() }));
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
  const paused = pausedForPreview(paths.stateDb);
  const preview = buildPreview({ ctx, snapshot, cfg, order: draft, local, paused });
  ui.showPreview(preview);
  const shown: StartOutcome = setup === undefined ? { preview } : { preview, setup };
  if (input.dryRun) return shown;
  if (preview.obstacles > 0 && !input.yes) {
    if (!ui.tty) {
      throw new BackeError('usage', m.obstaclesNoTerminal(preview.obstacles), {
        hint: m.obstaclesNoTerminalHint,
      });
    }
    if (!(await ui.confirm(m.confirmObstacles(preview.obstacles)))) return shown;
  }

  input.signal.throwIfAborted();
  const { db, fresh } = openStateDb(paths.stateDb);
  let placed: { order: OrderRow; created: boolean };
  let instance: ReturnType<typeof instanceStatus>;
  try {
    // Wie `startEngine`: Eine neu angelegte `state.db` verlangt die Rekonstruktion der Runs
    // (§2.9.4); sonst sähe die Engine danach eine vorhandene Datei und ließe sie aus.
    if (fresh) kvSet(db, RECONSTRUCT_KEY, '1');
    instance = instanceStatus(db, input.lock);
    placed = placeOrder(db, target, args, now());
  } finally {
    db.close();
  }

  const outcome: StartOutcome = { ...shown, ...placed };
  if (instance.running) {
    return { ...outcome, handedTo: { host: instance.host as string, pid: instance.pid as number } };
  }
  await loop(input, foregroundDone);
  return outcome;
}

/**
 * `backe loop run`: die Schleife, bis `signal` abbricht, auch ohne Aufträge. Ohne Config ist es
 * `usage` mit dem Hinweis auf `backe loop init`, denn `run` richtet nie ein (§2.3.2).
 */
export async function runService(input: ServiceInput): Promise<void> {
  const paths = loopPaths(input.homes, input.backlog);
  if ((await readLoopConfig(paths.config)) === undefined) {
    throw new BackeError('usage', m.notSetUp(paths.config), { hint: m.noConfigHint });
  }
  await loop(input, () => false);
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
