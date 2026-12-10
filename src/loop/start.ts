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
import { parseRepoRef } from '../core/names.ts';
import { normalizeRepoUrl } from '../core/url.ts';
import type { Notice } from '../ops/notice.ts';
import type { OpOf } from '../ops/operation.ts';
import { openSnapshot } from '../services/read.ts';
import { locateRepo, noLocalPath } from '../services/repo-local.ts';
import { bindContextRepo, registrationOp, withRegistration } from '../services/repo-register.ts';
import type { WatchFn } from '../services/watch.ts';
import { executeWrite } from '../services/write.ts';
import type { BacklogSnapshot } from '../store/snapshot.ts';
import { type LoopConfig, LoopConfigSchema, readLoopConfig } from './config.ts';
import {
  hasKvTable,
  isCorrupt,
  openMemoryStateDb,
  openStateDb,
  openStateDbReadOnly,
} from './db/open.ts';
import { kvSet, listRuns, type OrderRow, RECONSTRUCT_KEY } from './db/tables.ts';
import { DECISION_FORMAT } from './decision-read.ts';
import {
  type Engine,
  type EngineInput,
  roleContexts,
  startEngine,
  type TickResult,
} from './engine.ts';
import { type InstanceStatus, instanceStatus, NO_INSTANCE } from './instance.ts';
import { backstubeView } from './issue-view.ts';
import { m as notifyText } from './notify.messages.ts';
import type { OrderReport } from './order-end.ts';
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
import { buildPreview, type LocalRepo, type Preview } from './preview.ts';
import { checkProposal } from './proposal.ts';
import { runLoop } from './run-loop.ts';
import {
  findHarness,
  missingIdentities,
  runSetup,
  type SetupAsk,
  type SetupStep,
  setupPending,
} from './setup.ts';
import { closeShiftIfIdle, hasWork } from './shift.ts';
import { readPaused } from './snapshot.ts';
import { m } from './start.messages.ts';
import { type HoldReason, resolveWorkflows } from './workflows.ts';

export type StartUi = SetupAsk & {
  /**
   * Fragen sind möglich: Ein Terminal ist da (`io.stdinIsTTY && io.isTTY`), und die Ausgabe ist
   * Text. Nur dann richtet `start` ein.
   */
  tty: boolean;
  showPreview(p: Preview): void;
  showSetup(s: SetupStep): void;
  showTick(r: TickResult): void;
  /**
   * Bericht eines Auftrags, der im Vordergrund fertig wurde (`backstube.md §2.3.3`), samt dem Text
   * der Meldung `done`: Die CLI lädt `src/loop/` nur per `await import()` und rendert ihn nicht selbst.
   */
  showReport(r: OrderReport, text: string): void;
  /**
   * Hinweise und Warnungen des Link-Batches (`repo_registered`, eine gescheiterte Bindung,
   * repos.md §2.6), gleich nach dem Commit: Sie gelten auch, wenn `start` danach scheitert oder
   * erst nach der Schleife endet. Das Ergebnis trägt sie zusätzlich.
   */
  showNotices(notices: Notice[], warnings: string[]): void;
};

/** Testhaken der Schleife: Ersatz für `fs.watch` der Watch auf die Arbeitskopie (`runLoop`). */
export type LoopHooks = { watch?: WatchFn };

export type StartInput = EngineInput &
  LoopHooks & {
    /** Aufgelöst im aktuellen Verzeichnis: Sein Project-Repo (`ctx.repo`) ist das des Kontexts. */
    ctx: ResolvedContext;
    args: OrderArgs;
    dryRun: boolean;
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
  /** Berichte der Aufträge, die im Vordergrund fertig wurden, in dieser Reihenfolge. */
  reports?: OrderReport[];
  /** `repo_registered`, wenn `start` das Project-Repo des Kontexts gebunden hat (repos.md §2.6). */
  notices?: Notice[];
  /** Eine Bindung, die nach dem Commit scheiterte; der nächste Write im Clone holt sie nach. */
  warnings?: string[];
};

export type ServiceInput = EngineInput &
  LoopHooks & { ui: Pick<StartUi, 'showTick'>; signal: AbortSignal };

/**
 * `run` und `start` verlangen ein Backlog, das den Typ `decision` kennt, denn die Backstube legt
 * Fragen als Entscheidungen an (rueckfragen.md §2.11.6).
 */
function requireDecisionFormat(snapshot: BacklogSnapshot): void {
  const { version } = snapshot.config;
  if (version >= DECISION_FORMAT) return;
  throw new BackeError('validation', m.formatTooOld(version, DECISION_FORMAT), {
    hint: m.migrateHint,
  });
}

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

type PreviewState = {
  paused: Preview['paused'];
  live?: OrderRow;
  /** Issues mit einem Run in `runs`: ihr Proposal-Bezug wird nicht mehr geprüft (`backstube.md §2.5.7`). */
  ran: ReadonlySet<string>;
};

const NOTHING: PreviewState = { paused: { all: false, repos: [] }, ran: new Set() };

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
      const ran = new Set(listRuns(db).map((r) => r.issue_id));
      return { paused: readPaused(db), ran, ...(live === undefined ? {} : { live }) };
    } finally {
      db.close();
    }
  } catch (error) {
    if (!isCorrupt(error)) throw error;
    return NOTHING;
  }
}

/** Die Repos eines Auftrags: die Haupt-Repos seiner offenen Issues, ohne `@ref`, ohne Doppelte. */
function orderRepos(p: Preview): string[] {
  const names = p.items.flatMap((i) => (i.repo === undefined ? [] : [i.repo.split('@')[0]]));
  return [...new Set(names as string[])];
}

/**
 * Proposal-Hindernisse der Vorschau (`backstube.md §2.5.7` Punkt 2): je Issue mit
 * `backstube.proposal`, ohne früheren Run und mit Repo samt lokalem Pfad und `default_ref` der
 * Status des Proposals im Ziel-Branch. Ein Repo ohne lokalen Pfad ist ein Repo-Hindernis, kein
 * Proposal-Hindernis.
 */
async function proposalObstacles(
  snapshot: BacklogSnapshot,
  items: Preview['items'],
  local: ReadonlyMap<string, LocalRepo>,
  ran: ReadonlySet<string>,
): Promise<Map<string, HoldReason>> {
  const found = new Map<string, HoldReason>();
  for (const item of items) {
    const issue = snapshot.issues.get(item.id)?.data;
    const path = issue === undefined ? undefined : backstubeView(issue).proposal;
    if (path === undefined || ran.has(item.id) || item.repo === undefined) continue;
    let name: string;
    try {
      name = parseRepoRef(item.repo).name;
    } catch (error) {
      if (!(error instanceof BackeError)) throw error;
      continue;
    }
    const repo = local.get(name);
    if (repo?.defaultRef === undefined) continue;
    const hold = await checkProposal({
      clone: repo.path,
      ...(repo.canonical === undefined ? {} : { canonical: repo.canonical }),
      defaultRef: repo.defaultRef,
      path,
    });
    if (hold !== undefined) found.set(item.id, hold);
  }
  return found;
}

/**
 * Lokaler Pfad je Repo über die Bindung (`locateRepo`); ein Repo ohne brauchbaren Pfad
 * (`noLocalPath`) fehlt und ist ein Hindernis. Nur das Project-Repo des Kontexts, das `start`
 * nutzt (`adopted`), hat ohne Bindung die Wurzel seines Clones: `start` bindet sie nach dem
 * Link-Batch (repos.md §2.9).
 */
async function localPaths(
  ctx: ResolvedContext,
  snapshot: BacklogSnapshot,
  repos: readonly string[],
  adopted: string | undefined,
  reg: OpOf<'repo.add'> | undefined,
): Promise<Map<string, LocalRepo>> {
  const local = new Map<string, LocalRepo>();
  for (const name of repos) {
    try {
      const { path, defaultRef, canonical } = await locateRepo(ctx, name);
      local.set(
        name,
        defaultRef === undefined ? { path, canonical } : { path, defaultRef, canonical },
      );
    } catch (error) {
      if (!noLocalPath(error)) throw error;
    }
  }
  const root = ctx.repo.root;
  if (adopted !== undefined && root !== undefined && !local.has(adopted)) {
    // Ein Kandidat hat noch keine Entität: die Werte, mit denen `repo.add` ihn einträgt. Beide
    // `url` haben eine kanonische Form (Entität geprüft, `repoAddFields` wählt nur solche).
    const { url, default_ref: ref } = snapshot.repos.get(adopted)?.data ?? reg ?? {};
    local.set(adopted, {
      path: root,
      ...(url === undefined ? {} : { canonical: normalizeRepoUrl(url) }),
      ...(ref === undefined ? {} : { defaultRef: ref }),
    });
  }
  return local;
}

/**
 * Das Project-Repo des Kontexts, wenn der Auftrag es nutzt: Ein Issue nennt es, oder die Vorschau
 * verknüpft eines damit (`repo_source: 'context'`). Einen Kandidaten trägt erst diese Verknüpfung
 * ein; nennt ihn nur ein ungeprüftes `backstube.repo`, nutzt `start` ihn nicht.
 */
function adoptedRepo(
  ctx: ResolvedContext,
  snapshot: BacklogSnapshot,
  draft: Preview,
): string | undefined {
  const nick = ctx.repo.value;
  if (typeof nick !== 'string' || !orderRepos(draft).includes(nick)) return undefined;
  const linked = draft.items.some((i) => i.repo_source === 'context');
  return linked || snapshot.repos.has(nick) ? nick : undefined;
}

/**
 * Verknüpft die Issues, die die Vorschau mit dem Project-Repo des Kontexts gerechnet hat, in
 * einem Commit mit ihm; ein Kandidat trägt sich im selben Batch ein (repos.md §2.6, §2.9). Ohne
 * Verknüpfung kein Commit. Danach bindet `bindContextRepo` die Wurzel, sofern sie noch
 * ungebunden ist; scheitert das, ist es eine Warnung.
 */
async function linkContextRepo(
  ctx: ResolvedContext,
  p: Preview,
  adopted: string | undefined,
  reg: OpOf<'repo.add'> | undefined,
): Promise<Pick<StartOutcome, 'notices' | 'warnings'>> {
  if (adopted === undefined) return {};
  const links = p.items.flatMap((i) =>
    i.repo_source === 'context' && i.repo !== undefined
      ? [{ op: 'issue.link' as const, id: i.id, repo: i.repo }]
      : [],
  );
  if (links.length > 0) {
    await executeWrite(ctx, { kind: 'derive', derive: (s) => withRegistration(s, reg, links) });
  }
  const { notices, warnings } = await bindContextRepo(ctx);
  return {
    ...(notices.length === 0 ? {} : { notices }),
    ...(warnings.length === 0 ? {} : { warnings }),
  };
}

/**
 * Darf `start` im Vordergrund enden? Erst wenn kein Auftrag mehr `active` oder `stuck` ist und kein
 * Run und kein Merge-Job mehr auf `running` steht: Nach `stop` enden laufende Phasen und Merge-Jobs
 * regulär (`backstube.md §2.3.1`), und das Ende der Schleife beendete sonst ihre Sessions. Ein Job
 * auf `pending` läuft nicht; der nächste `start` oder `run` nimmt ihn auf, und einen hinter einem
 * abgebrochenen Issue startet die Queue ohnehin nie.
 */
function foregroundDone(db: DatabaseSync): boolean {
  return !hasWork(db);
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
    // Das Ende eines Merge-Jobs weckt die Schleife (`backstube.md §2.9.3`, »Wann ein Tick läuft«).
    wakeup: (wake) => engine.onJobEnd(wake),
    ...(input.watch === undefined ? {} : { watch: input.watch }),
    until: (result) => {
      input.ui.showTick(result);
      // Zwischen Tick und dieser Prüfung kann ein Merge-Job enden oder ein `stop` wirken; endet die
      // Schleife deshalb, schließt sie die Schicht selbst, die der Tick noch offen sah.
      const end = done(engine.deps.db);
      if (end) closeShiftIfIdle(engine.deps.db, engine.deps.now());
      return end;
    },
  });
}

/** Die gespeicherte Config des Backlogs oder, ohne Datei, die der Vorschau (`previewConfig`). */
export async function loopConfigOrPreview(
  ctx: ResolvedContext,
  homes: Homes,
  backlog: string,
): Promise<LoopConfig> {
  return (await readLoopConfig(loopPaths(homes, backlog).config)) ?? (await previewConfig(ctx));
}

/** Die Config ohne Datei: Defaults samt dem Harness, den `findHarness` auf dem `PATH` findet. */
async function previewConfig(ctx: ResolvedContext): Promise<LoopConfig> {
  const base = LoopConfigSchema.parse({ human: requireUser(ctx) });
  const found = await findHarness(ctx.env);
  if (found === undefined) return base;
  return LoopConfigSchema.parse({
    human: base.human,
    harnesses: { [base.harness]: { runtime: 'acp', command: [...found.command] } },
  });
}

/**
 * `backe loop start`. Ablauf: Ziel auflösen, `--workflow` prüfen, bei fehlender Config oder neuen
 * Repos einrichten (nur mit `ui.tty`, nie bei `dryRun`), Vorschau zeigen, Issues ohne Repo mit
 * dem Project-Repo des Kontexts verknüpfen (ein Kandidat trägt sich dabei ein, auch ohne Terminal,
 * repos.md §2.9) und es binden, Auftrag ablegen; ist `signal` bis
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
  requireDecisionFormat(snapshot);
  const target = resolveOrderTarget(ctx, snapshot, args);

  const stored = await readLoopConfig(paths.config);
  if (stored === undefined && !input.dryRun && !ui.tty) {
    throw new BackeError('usage', m.noConfigNoTerminal(paths.config), { hint: m.noConfigHint });
  }
  // Ohne Config rechnet die Vorschau mit den Defaults und dem Harness, den die Einrichtung auf dem
  // `PATH` fände; die Einrichtung ändert keine Workflows.
  let cfg = stored ?? (await previewConfig(ctx));
  checkWorkflow(cfg, args.workflow);

  // Läuft für das Ziel schon ein Auftrag, bleibt er, wie er ist: Die Vorschau rechnet mit ihm.
  const { paused, live, ran } = previewState(paths.stateDb, target);
  const basis = live ?? draftOrder(target, args, now());
  const canSetup = !input.dryRun && ui.tty;
  const nick = ctx.repo.value;
  const scope = {
    ctx,
    snapshot,
    order: basis,
    ...(typeof nick === 'string' ? { contextRepo: nick } : {}),
  };
  const draft = buildPreview({ ...scope, cfg, local: new Map() });
  const repos = orderRepos(draft);
  const adopted = adoptedRepo(ctx, snapshot, draft);
  // Einmal je `start` aus dem Clone gelesen: Vorschau und Link-Batch nutzen dieselben Werte.
  const reg = adopted === undefined ? undefined : await registrationOp(ctx, adopted);
  let setup: SetupStep[] | undefined;
  const needsSetup =
    stored === undefined || (await setupPending(ctx, input.homes, stored, repos, snapshot));
  // Ohne Identität scheitert jeder Write unter einer Rolle; ohne Terminal richtet `start` nichts ein.
  const unknown = stored === undefined ? [] : missingIdentities(ctx, stored);
  if (unknown.length > 0 && !input.dryRun && !ui.tty) {
    throw new BackeError('usage', m.identitiesMissing(unknown.join(', ')), {
      hint: m.noConfigHint,
    });
  }
  if (needsSetup && canSetup) {
    const report = (s: SetupStep) => ui.showSetup(s);
    ({ config: cfg, steps: setup } = await runSetup({
      ctx,
      homes: input.homes,
      repos,
      ask: ui,
      report,
    }));
    // Ctrl-C außerhalb einer Frage bricht nur das Signal ab; die Einrichtung endet regulär.
    input.signal.throwIfAborted();
  }

  const local = await localPaths(ctx, snapshot, repos, adopted, reg);
  const first = buildPreview({ ...scope, cfg, local, paused });
  const proposals = await proposalObstacles(snapshot, first.items, local, ran);
  const preview = buildPreview({ ...scope, cfg, local, paused, proposals });
  ui.showPreview(preview);
  const shown: StartOutcome = setup === undefined ? { preview } : { preview, setup };
  if (input.dryRun) return { ...shown, ...ignoredBy(live, args) };
  // Hindernisse sind keine Fehler (`backstube.md §2.3.1`): Die Vorschau nennt sie, gefragt wird nicht.
  input.signal.throwIfAborted();
  const linked = await linkContextRepo(ctx, preview, adopted, reg);
  if (linked.notices !== undefined || linked.warnings !== undefined) {
    ui.showNotices(linked.notices ?? [], linked.warnings ?? []);
  }
  const { placed, instance } = admit(paths.stateDb, target, args, now, input.lock);
  const outcome: StartOutcome = {
    ...shown,
    ...linked,
    ...placed,
    ...(placed.created ? {} : ignoredBy(placed.order, args)),
  };
  if (instance.running) return { ...outcome, handedTo: { host: instance.host, pid: instance.pid } };

  const reports: OrderReport[] = [];
  const onReport = (r: OrderReport) => {
    reports.push(r);
    ui.showReport(r, notifyText.done(r));
  };
  let engine: Engine;
  try {
    engine = await startEngine({ ...input, onReport });
  } catch (error) {
    // Eine Instanz, die nach der Prüfung startete, übernimmt den schon angenommenen Auftrag.
    if (!isConflict(error)) throw error;
    const late = lateInstance(paths.stateDb, input.lock);
    if (late.running) return { ...outcome, handedTo: { host: late.host, pid: late.pid } };
    // Die andere Instanz startet noch (oder ist schon wieder weg): Der Auftrag steht trotzdem.
    throw new BackeError('conflict', (error as BackeError).message, { hint: m.orderPlacedHint });
  }
  await loop(engine, input, foregroundDone);
  return reports.length === 0 ? outcome : { ...outcome, reports };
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
  const as = roleContexts(input.homes, input.env, input.backlog);
  requireDecisionFormat((await openSnapshot(await as('backstube'))).snapshot);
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
    const order = withdrawOrder(db, target);
    // Ohne Instanz kommt kein Tick, der die Schicht schließt (`backstube.md §2.3.1`). Mit Instanz
    // schließt sie deren Tick: Ein Tick, der gerade einen Run startet, bekäme sonst eine zweite Schicht.
    if (!instanceStatus(db).running) closeShiftIfIdle(db, new Date());
    return order;
  } finally {
    db.close();
  }
}
