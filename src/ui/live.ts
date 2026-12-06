/**
 * Live-Zustand eines Backlogs für den Event-Stream von `backe ui` (ui.md §2.4): Watcher auf die
 * Arbeitskopie, Snapshot per Delta fortschreiben, Patches mit fortlaufendem `rev` an die
 * Abonnenten, Puffer für das Nachholen. Ereignisse setzen nur Flags; eine einzige Schleife arbeitet
 * sie nacheinander ab (Single-Flight mit Nachlauf). So verschmelzen Bursts, und kein Patch
 * überholt einen anderen.
 */
import { createHash, randomBytes } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { identityKey, type ResolvedContext } from '../context/resolve.ts';
import { readUserConfig, userConfigPath } from '../context/user-config.ts';
import { compareCodeUnits } from '../core/compare.ts';
import { BackeError, isSystemError } from '../core/errors.ts';
import { git } from '../git/exec.ts';
import { resolveCommit, treeChanges } from '../git/history.ts';
import { stateDir } from '../git/local-state.ts';
import { requireRoot } from '../services/read.ts';
import type { SyncDeps } from '../services/sync.ts';
import {
  fsWatch,
  unnamedSelf,
  type Watched,
  type WatchFn,
  watchWorkingCopy,
} from '../services/watch.ts';
import {
  type BacklogSnapshot,
  loadSnapshot,
  orphanedProjectPaths,
  snapshotAt,
} from '../store/snapshot.ts';
import { startPeriodicSync } from '../tools/sync.ts';
import { issueActors, mergeActors } from './actors.ts';
import type { PatchJson, ServerEvent } from './api.ts';
import {
  BACKLOG_DIRS,
  diffTables,
  type EntityTable,
  entityTable,
  needsFullReload,
  touchedIssue,
  watchedPath,
} from './delta.ts';
import { m } from './live.messages.ts';
import { hasLoopConfig, LOOP_DEBOUNCE_MS, LoopWatch } from './live-loop.ts';
import { hasOwnCopy, syncJson, uiBindings } from './state.ts';

/** Zeitkonstanten und Puffergröße aus ui.md §2.4.1 und §2.4.3. */
export const LIVE_TIMING = {
  debounceMs: 150,
  loopMs: LOOP_DEBOUNCE_MS,
  safetyMs: 10_000,
  heartbeatMs: 15_000,
  lingerMs: 30_000,
  buffer: 200,
} as const;

export type LiveListener = (event: ServerEvent, id: string) => void;

export type LiveDeps = {
  /** Test-Hook: Ersatz für `fs.watch`, etwa um Ereignisse zu unterdrücken. */
  watch?: WatchFn;
  sync?: SyncDeps;
};

/** `<boot>:<rev>` → Teile; alles andere `undefined`. */
export function parseEventId(id: string | undefined): { boot: string; rev: number } | undefined {
  const m = /^([0-9a-f]{8}):(0|[1-9]\d*)$/.exec(id ?? '');
  if (m === null) return undefined;
  const rev = Number(m[2]);
  return Number.isSafeInteger(rev) ? { boot: m[1] as string, rev } : undefined;
}

const MISSING = new Set(['ENOENT', 'ENOTDIR', 'EISDIR']);

/** Inhalt der Pfade im Arbeitsbaum; eine fehlende Datei (oder ein Verzeichnis) ist `null`. */
async function readPaths(
  root: string,
  paths: readonly string[],
): Promise<{ path: string; content: string | null }[]> {
  return Promise.all(
    paths.map(async (path) => {
      try {
        return { path, content: await readFile(join(root, path), 'utf8') };
      } catch (err) {
        if (MISSING.has((err as NodeJS.ErrnoException).code ?? '')) return { path, content: null };
        throw err;
      }
    }),
  );
}

/** Pfade, die zwischen zwei Commits geändert sind. */
async function changedPaths(root: string, from: string, to: string): Promise<string[]> {
  return (await treeChanges(root, from, to)).map((c) => c.path);
}

/** Die gesammelten Actors, beschränkt auf die Issues des Patches; `undefined`, wenn keine bleiben. */
function patchActors(
  patch: PatchJson,
  actors: Map<string, Set<string>>,
): Record<string, string[]> | undefined {
  const ids = new Set<string>(patch.touched);
  for (const issue of patch.upsert.issues ?? []) ids.add(issue.id);
  for (const id of patch.remove.issues ?? []) ids.add(id);
  const out: Record<string, string[]> = {};
  for (const id of [...ids].sort(compareCodeUnits)) {
    const handles = actors.get(id);
    if (handles !== undefined) out[id] = [...handles].sort(compareCodeUnits);
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

/**
 * Signatur eines Pfads für `touched`: Inhalts-Hash einer Datei, `dir` für ein Verzeichnis, `gone`
 * für einen fehlenden. Nach Inhalt, nicht nach mtime: `backe commit` schreibt unveränderte Dateien
 * neu, und das ist keine Änderung.
 */
async function signature(root: string, path: string): Promise<string> {
  try {
    return createHash('sha256')
      .update(await readFile(join(root, path)))
      .digest('hex');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? '';
    if (code === 'EISDIR') return 'dir';
    if (MISSING.has(code)) return 'gone';
    throw err;
  }
}

export type LiveStartOptions = {
  boot: string;
  /** Der erste `rev`. */
  rev: number;
  deps?: LiveDeps;
  /**
   * Löst die Bindungen der Project-Repos (Nick → Pfad, nur mit Schreibrecht) frisch auf; jede Runde
   * ruft es neu, damit `path` im Patch dem Stand der User-Config folgt (repos.md §2.10). Ohne
   * Angabe liest es nur die User-Config neu (`freshBindings`), mit Homes, Backlog und Handle des
   * Kontexts, mit dem der Watcher startete.
   */
  bindings?: () => Promise<Map<string, string> | undefined>;
  /** Wohin Meldungen des Watchers gehen, in der CLI `env.io.stderr`. */
  stderr: (text: string) => void;
  /**
   * Synchron, sobald der Watcher endet (ohne Abonnenten nach `lingerMs`, oder per `stop`), mit dem
   * letzten `rev`: Danach entsteht kein Patch mehr.
   */
  onStop?: (rev: number) => void;
};

/**
 * Die Bindungen aus der frisch gelesenen User-Config: Homes, Backlog und Handle bleiben die des
 * Startkontexts, ohne erneutes Auflösen samt git; den Key liest es wie `resolveContext` aus
 * `identities`, sodass die Schreibrechte-Schranke von `uiBindings` dem Stand der Config folgt.
 */
async function freshBindings(ctx: ResolvedContext): Promise<Map<string, string> | undefined> {
  const userConfig = await readUserConfig(ctx.homes.backeHome);
  const handle = ctx.user.value;
  const key =
    handle === undefined
      ? undefined
      : identityKey(userConfig, ctx.homes, ctx.backlog.value, handle);
  return uiBindings({ ...ctx, userConfig, user: { ...ctx.user, key } });
}

export class LiveBacklog {
  readonly #ctx: ResolvedContext;
  #bindingsDirty = false;
  #bindingsError: string | undefined;
  /** Die Bindungen des letzten Vergleichs; bei unlesbarer Config bleiben sie stehen. */
  #shown: Map<string, string> | undefined;
  #configWatch: { close(): void } | undefined;
  readonly #bindingsOf: () => Promise<Map<string, string> | undefined>;
  readonly #stderr: (text: string) => void;
  readonly #root: string;
  readonly #boot: string;
  readonly #onStop: (rev: number) => void;
  #snapshot!: BacklogSnapshot;
  #table!: EntityTable;
  #head = '';
  /** Handles der Commits seit dem letzten Vergleich je Issue; der nächste Patch hängt sie an. */
  #actors = new Map<string, Set<string>>();
  #rev: number;
  #buffer: PatchJson[] = [];
  #sync: { json: Record<string, unknown>; text: string } | undefined;
  readonly #listeners = new Set<LiveListener>();
  /** Zuletzt gesehene Signatur je Kommentar- oder Anhangspfad; nur eine Änderung ergibt `touched`. */
  readonly #touchSigs = new Map<string, string>();
  /** Inhalts-Signatur je geänderter Datei im Arbeitsbaum beim letzten Blick des Sicherheitsnetzes. */
  #dirtySigs = new Map<string, string>();
  #scanDue = false;

  /** Offene Arbeit: Pfade aus dem Arbeitsbaum, vollständiges Neuladen, Ref, Sync-Zustand. */
  readonly #paths = new Set<string>();
  #full = false;
  #treeReady = false;
  #refDirty = false;
  #syncDirty = false;
  #running: Promise<void> | undefined;
  /** Erst nach dem Laden des Stands laufen Runden; Ereignisse davor bleiben als Flags liegen. */
  #ready = false;

  #watched: Watched | undefined;
  #stopPeriodic: () => void = () => {};
  /** Höchstens eine; entsteht, sobald das Backlog eine Loop-Config hat (`ui.md` §2.4.1 Punkt 6). */
  #loop: LoopWatch | undefined;
  /** Laufender Start der Loop-Watch; `idle` und `stop` warten ihn ab. */
  #loopStarting: Promise<void> | undefined;
  /** Test-Hook aus `LiveDeps`, auch für den Watch der Loop-Watch. */
  #watchFn: WatchFn | undefined;
  #treeTimer: ReturnType<typeof setTimeout> | undefined;
  #syncTimer: ReturnType<typeof setTimeout> | undefined;
  #lingerTimer: ReturnType<typeof setTimeout> | undefined;
  #safety: ReturnType<typeof setInterval> | undefined;
  #stopped = false;

  private constructor(ctx: ResolvedContext, root: string, opts: LiveStartOptions) {
    this.#ctx = ctx;
    this.#bindingsOf = opts.bindings ?? (() => freshBindings(ctx));
    this.#stderr = opts.stderr;
    this.#root = root;
    this.#boot = opts.boot;
    this.#rev = opts.rev;
    this.#onStop = opts.onStop ?? (() => {});
  }

  /**
   * Beginnt zu beobachten und lädt danach den Stand von `root` des Kontexts: erst die Watcher, dann
   * `HEAD`, dann der Snapshot. Was sich dazwischen ändert, liegt als Ereignis vor und läuft nach dem
   * Laden als Runde; nichts fällt in eine Lücke. Ohne Arbeitskopie oder mit kaputter Backlog-Config
   * wirft es wie `/state` und hinterlässt weder Watcher noch Timer.
   */
  static async start(ctx: ResolvedContext, opts: LiveStartOptions): Promise<LiveBacklog> {
    const live = new LiveBacklog(ctx, requireRoot(ctx), opts);
    try {
      await live.#open(opts.deps ?? {});
    } catch (err) {
      live.#teardown();
      await live.#loopStarting;
      throw err;
    }
    return live;
  }

  async #open(deps: LiveDeps): Promise<void> {
    this.#watchFn = deps.watch;
    const ownCopy = await hasOwnCopy(this.#ctx);
    const syncDir = ownCopy ? await stateDir(this.#root) : undefined;
    this.#watched = await watchWorkingCopy(
      this.#root,
      {
        ...(syncDir === undefined ? {} : { syncDir }),
        ...(deps.watch === undefined ? {} : { watch: deps.watch }),
      },
      {
        ref: () => {
          this.#refDirty = true;
          this.#kick();
        },
        paths: (paths) => {
          if (paths === 'all') this.#full = true;
          else for (const p of paths) this.#paths.add(p);
          clearTimeout(this.#treeTimer);
          this.#treeTimer = setTimeout(() => {
            this.#treeReady = true;
            this.#kick();
          }, LIVE_TIMING.debounceMs);
        },
        sync: () => {
          clearTimeout(this.#syncTimer);
          this.#syncTimer = setTimeout(() => {
            this.#syncDirty = true;
            this.#kick();
          }, LIVE_TIMING.debounceMs);
        },
      },
    );
    // Die User-Config (`config.jsonc` in `BACKE_HOME`) trägt die Bindungen; ihr Verzeichnis wird nur
    // flach beobachtet. Geschrieben wird sie über Temp-Datei und Umbenennen, das Ereignis trägt den
    // echten Namen. Verlorene Ereignisse fängt das Sicherheitsnetz: Jede Runde löst neu auf.
    const config = userConfigPath(this.#ctx.homes.backeHome);
    this.#configWatch = unnamedSelf(deps.watch ?? fsWatch)(
      dirname(config),
      { recursive: false },
      (name) => {
        if (name !== null && name !== basename(config)) return;
        this.#bindingsDirty = true;
        this.#kick();
      },
    );
    // Sicherheitsnetz: `fs.watch` kann Ereignisse verlieren. Regelmäßig werden `HEAD` und die im
    // Arbeitsbaum geänderten Dateien mit dem letzten Blick verglichen.
    this.#safety = setInterval(() => {
      this.#refDirty = true;
      this.#scanDue = true;
      this.#kick();
      this.#loopTick();
    }, LIVE_TIMING.safetyMs);
    this.#head = await resolveCommit(this.#root, 'HEAD');
    this.#dirtySigs = await this.#dirtyFiles();
    this.#snapshot = await loadSnapshot(this.#root);
    this.#table = entityTable(this.#snapshot, { bindings: await this.#resolveBindings() });
    if (ownCopy) await this.#openSync(deps);
    this.#loopTick();
    await this.#loopStarting;
    this.#ready = true;
    this.#linger();
    this.#kick();
  }

  /**
   * Nur bei eigener Arbeitskopie, erst nach `HEAD` und Snapshot: Sync-Zustand und periodischer
   * Sync. Die Reihenfolge zählt: Ein Commit nach dem Lesen von `HEAD` bewegt den Ref, die nächste
   * Runde liest dann auch den Sync-Zustand neu. Läse der Start `unpushed` vor `HEAD`, stünde ein
   * Commit dazwischen schon in `hello`, und keine Runde holte `unpushed` nach.
   */
  async #openSync(deps: LiveDeps): Promise<void> {
    const sync = await syncJson(this.#ctx);
    if (sync !== null) this.#sync = { json: sync, text: JSON.stringify(sync) };
    this.#stopPeriodic = await startPeriodicSync(this.#ctx, deps.sync);
  }

  /**
   * Takt für den Loop-Zustand: Die laufende Loop-Watch prüft `data_version` und die Instanz; ohne
   * sie startet eine, sobald die Loop-Config da ist. Ein gescheiterter Start versucht es im
   * nächsten Takt wieder.
   */
  #loopTick(): void {
    if (this.#stopped) return;
    if (this.#loop !== undefined) {
      this.#loop.poke();
      return;
    }
    if (this.#loopStarting !== undefined) return;
    const starting = this.#startLoop();
    this.#loopStarting = starting;
    void starting.finally(() => {
      if (this.#loopStarting === starting) this.#loopStarting = undefined;
    });
  }

  async #startLoop(): Promise<void> {
    const homes = this.#ctx.homes;
    const backlog = this.#ctx.backlog.value;
    try {
      if (!(await hasLoopConfig(homes, backlog)) || this.#stopped) return;
      const loop = await LoopWatch.start({
        homes,
        backlog,
        ctx: async () => this.#ctx,
        // Der zuletzt ausgelieferte Stand; vor dem ersten Laden (ein früher Takt) noch keiner.
        snapshot: () => this.#snapshot as BacklogSnapshot | undefined,
        ...(this.#watchFn === undefined ? {} : { watch: this.#watchFn }),
        emit: (event) => {
          if (!this.#stopped) this.#emit(event, this.#id());
        },
      });
      if (this.#stopped) loop.stop();
      else this.#loop = loop;
    } catch {
      // Etwa ein Watch, der sich nicht öffnen lässt: Der nächste Takt versucht es wieder.
    }
  }

  /** Watcher, Timer und periodischen Sync abbauen. */
  #teardown(): void {
    this.#stopped = true;
    clearTimeout(this.#treeTimer);
    clearTimeout(this.#syncTimer);
    clearTimeout(this.#lingerTimer);
    clearInterval(this.#safety);
    this.#watched?.close();
    this.#configWatch?.close();
    this.#stopPeriodic();
    this.#loop?.stop();
    this.#listeners.clear();
  }

  get rev(): number {
    return this.#rev;
  }

  /** Der zuletzt ausgelieferte Backlog-Snapshot (`ui.md` §2.4.2). */
  get snapshot(): BacklogSnapshot {
    return this.#snapshot;
  }

  get head(): string {
    return this.#head;
  }

  /** Ob der Watcher beendet ist; ein beendeter liefert keine Patches mehr. */
  get stopped(): boolean {
    return this.#stopped;
  }

  /** Event-ID des aktuellen Stands, `<boot>:<rev>`. */
  get eventId(): string {
    return this.#id();
  }

  #id(): string {
    return `${this.#boot}:${this.#rev}`;
  }

  /**
   * Meldet `listener` an: zuerst `hello`, dann mit `lastEventId` die verpassten Patches oder `reset`
   * (fremder Prozess, außerhalb des Puffers, ungültig), danach der Sync-Zustand, falls es einen
   * gibt, zuletzt der Loop-Zustand, falls das Backlog eine Loop-Config hat. Liefert die
   * Abmeldung; mit dem letzten Abonnenten beginnt die Frist bis zum Ende.
   */
  subscribe(listener: LiveListener, lastEventId?: string): () => void {
    clearTimeout(this.#lingerTimer);
    listener({ event: 'hello', data: { rev: this.#rev, head: this.#head } }, this.#id());
    if (lastEventId !== undefined) {
      const missed = this.#since(lastEventId);
      if (missed === undefined) listener({ event: 'reset', data: {} }, this.#id());
      else for (const p of missed) listener({ event: 'patch', data: p }, `${this.#boot}:${p.rev}`);
    }
    if (this.#sync !== undefined) listener({ event: 'sync', data: this.#sync.json }, this.#id());
    const loop = this.#loop?.current();
    if (loop !== undefined) listener({ event: 'loop', data: loop }, this.#id());
    this.#listeners.add(listener);
    return () => {
      if (this.#listeners.delete(listener) && this.#listeners.size === 0) this.#linger();
    };
  }

  subscribers(): number {
    return this.#listeners.size;
  }

  /** Patches nach der Event-ID; `undefined`, wenn sie nicht aus diesem Puffer nachholbar sind. */
  #since(lastEventId: string): PatchJson[] | undefined {
    const parsed = parseEventId(lastEventId);
    if (parsed === undefined || parsed.boot !== this.#boot || parsed.rev > this.#rev) {
      return undefined;
    }
    if (parsed.rev === this.#rev) return [];
    const first = this.#buffer[0]?.rev ?? this.#rev + 1;
    if (parsed.rev + 1 < first) return undefined;
    return this.#buffer.filter((p) => p.rev > parsed.rev);
  }

  #linger(): void {
    clearTimeout(this.#lingerTimer);
    if (this.#stopped) return;
    this.#lingerTimer = setTimeout(() => {
      if (this.#listeners.size === 0) void this.stop();
    }, LIVE_TIMING.lingerMs);
  }

  #emit(event: ServerEvent, id: string): void {
    for (const l of [...this.#listeners]) {
      try {
        l(event, id);
      } catch {
        // Ein Abonnent, der nicht mehr schreiben kann, verliert nur sich selbst.
        this.#listeners.delete(l);
      }
    }
  }

  #due(): boolean {
    return (
      !this.#stopped &&
      (this.#refDirty || this.#treeReady || this.#syncDirty || this.#bindingsDirty)
    );
  }

  #kick(): void {
    if (!this.#ready || this.#running !== undefined || !this.#due()) return;
    const run = (async () => {
      while (this.#due()) {
        try {
          await this.#round();
        } catch {
          // Ein unerwarteter Fehler kostet nur diese Runde; die nächste lädt vollständig.
          this.#full = true;
        }
      }
    })();
    // Erst zuweisen, dann abmelden: Auch eine Schleife, die sofort fertig wäre, bleibt nicht hängen.
    this.#running = run;
    void run.finally(() => {
      if (this.#running === run) this.#running = undefined;
    });
  }

  /**
   * Wartet, bis nichts mehr läuft: keine Runde, kein Start und kein Lesen der Loop-Watch. Ein noch
   * entprellender Anlass zählt nicht.
   */
  async idle(): Promise<void> {
    do {
      while (this.#running !== undefined) await this.#running;
      await this.#loopStarting;
      await this.#loop?.idle();
    } while (this.#running !== undefined);
  }

  /**
   * Geänderte, neue und gelöschte Dateien der Backlog-Verzeichnisse gegenüber `HEAD` samt
   * Inhalts-Signatur. `--no-optional-locks`: Der Blick schreibt den Index nicht und kommt so keinem
   * Write in die Quere.
   */
  async #dirtyFiles(): Promise<Map<string, string>> {
    const { stdout } = await git(
      [
        '--no-optional-locks',
        'status',
        '--porcelain=v1',
        '-z',
        '--untracked-files=all',
        '--no-renames',
        '--',
        ...BACKLOG_DIRS,
      ],
      { cwd: this.#root },
    );
    const sigs = new Map<string, string>();
    for (const entry of stdout.split('\0')) {
      const path = entry.slice(3);
      if (path === '' || !watchedPath(path)) continue;
      sigs.set(path, await signature(this.#root, path));
    }
    return sigs;
  }

  /** Dateien im Arbeitsbaum, die sich seit dem letzten Blick geändert haben. */
  async #scan(): Promise<string[]> {
    const now = await this.#dirtyFiles();
    const changed: string[] = [];
    for (const [path, sig] of now) if (this.#dirtySigs.get(path) !== sig) changed.push(path);
    // Nicht mehr geändert heißt: wieder gleich `HEAD`; auch das kann sichtbar sein.
    for (const path of this.#dirtySigs.keys()) if (!now.has(path)) changed.push(path);
    this.#dirtySigs = now;
    return changed;
  }

  /**
   * Ob ein Pfad aus dem Arbeitsbaum keine Datei nennt: ein Verzeichnis (FSEvents fasst Änderungen
   * so zusammen, inotify meldet ein neues) oder einen verschwundenen Pfad, der eines gewesen sein
   * kann. Welche Dateien darunter sich geändert haben, sagt erst ein Blick auf den Arbeitsbaum
   * (`#scan`).
   */
  async #vague(paths: Iterable<string>): Promise<boolean> {
    for (const p of paths) {
      try {
        if ((await stat(join(this.#root, p))).isDirectory()) return true;
      } catch (err) {
        if (MISSING.has((err as NodeJS.ErrnoException).code ?? '')) return true;
        throw err;
      }
    }
    return false;
  }

  /**
   * Die Bindungen dieser Runde. Ist die User-Config nicht lesbar (etwa mitten in einem Hand-Edit),
   * bleiben die zuletzt gezeigten Pfade stehen und die Runde läuft weiter; sonst käme sie nie zum
   * Zurücksetzen ihrer Flags und liefe in einer Schleife. Der Fehler geht je neuer Meldung einmal
   * an `stderr`. Jeder andere Fehler ist ein Programmfehler und geht weiter.
   */
  async #resolveBindings(): Promise<Map<string, string> | undefined> {
    try {
      const bindings = await this.#bindingsOf();
      this.#bindingsError = undefined;
      this.#shown = bindings;
      return bindings;
    } catch (err) {
      if (!(err instanceof BackeError) && !isSystemError(err)) throw err;
      if (this.#bindingsError !== err.message) {
        this.#bindingsError = err.message;
        this.#stderr(`${m.bindingsUnreadable(err.message)}\n`);
      }
      return this.#shown;
    }
  }

  async #round(): Promise<void> {
    const scanned = this.#scanDue;
    if (scanned) {
      this.#scanDue = false;
      for (const p of await this.#scan()) this.#paths.add(p);
    }
    const tree = this.#refDirty || this.#treeReady;
    this.#bindingsDirty = false;
    const bindings = await this.#resolveBindings();
    this.#refDirty = false;
    this.#treeReady = false;
    let syncDue = this.#syncDirty;
    this.#syncDirty = false;
    if (tree) {
      if (await this.#refresh(scanned, bindings)) syncDue = true;
    } else {
      this.#publish(this.#snapshot, bindings, this.#head, [], false);
    }
    if (syncDue) await this.#refreshSync();
  }

  /**
   * Issues, deren Kommentar- oder Anhangspfade sich seit dem letzten Blick geändert haben. Ein
   * Verzeichnis zählt nicht selbst; seine geänderten Dateien kommen aus dem Diff oder dem Blick auf
   * den Arbeitsbaum.
   */
  async #touched(paths: Iterable<string>): Promise<string[]> {
    const ids = new Set<string>();
    for (const p of paths) {
      const id = touchedIssue(p);
      if (id === undefined) continue;
      const sig = await signature(this.#root, p);
      if (sig === 'dir') continue;
      if (this.#touchSigs.get(p) !== sig) ids.add(id);
      this.#touchSigs.set(p, sig);
    }
    return [...ids];
  }

  /**
   * Schreibt den Snapshot fort; liefert, ob `HEAD` sich bewegt hat. `scanned`: Die Runde hat den
   * Arbeitsbaum schon angesehen (Sicherheitsnetz), ein zweiter Blick fände nichts Neues.
   */
  async #refresh(scanned: boolean, bindings: Map<string, string> | undefined): Promise<boolean> {
    const paths = new Set(this.#paths);
    this.#paths.clear();
    let full = this.#full;
    this.#full = false;
    let head: string;
    try {
      // Nennt ein Ereignis keine Datei, oder lädt die Runde ohnehin vollständig, findet der Blick
      // auf den Arbeitsbaum die geänderten; sonst gingen Kommentare und Anhänge ohne Commit bis
      // zum Sicherheitsnetz verloren.
      if (!scanned && (full || (await this.#vague(paths)))) {
        for (const p of await this.#scan()) paths.add(p);
      }
    } catch {
      full = true;
    }
    try {
      head = await resolveCommit(this.#root, 'HEAD');
    } catch {
      head = this.#head;
    }
    const moved = head !== this.#head;
    if (!moved && !full && paths.size === 0) {
      this.#publish(this.#snapshot, bindings, head, [], false);
      return false;
    }
    if (moved) {
      try {
        for (const p of await changedPaths(this.#root, this.#head, head)) {
          if (watchedPath(p)) paths.add(p);
        }
      } catch {
        full = true;
      }
    }
    if (moved) {
      try {
        mergeActors(this.#actors, await issueActors(this.#root, this.#head, head));
      } catch {
        // Ohne Actors bleibt der Patch, was er war: ein Hinweis fehlt, keine Änderung.
      }
    }
    this.#head = head;
    for (const p of paths) if (needsFullReload(p)) full = true;
    let next: BacklogSnapshot;
    let touched: string[];
    try {
      touched = await this.#touched(paths);
      if (full) {
        next = await loadSnapshot(this.#root);
      } else {
        // Kommentare und Anhänge liest der Snapshot nicht; sie stehen nur in `touched`.
        const entityPaths = [...paths].filter(
          (p) => p.endsWith('.md') && touchedIssue(p) === undefined,
        );
        const reread = [...new Set([...entityPaths, ...orphanedProjectPaths(this.#snapshot)])];
        next = snapshotAt(this.#snapshot, await readPaths(this.#root, reread));
      }
    } catch {
      // Kaputte Config oder ein Lesefehler: Der Stand bleibt; die nächste Runde lädt ganz neu.
      this.#full = true;
      for (const p of paths) this.#paths.add(p);
      return moved;
    }
    // `#publish` verwirft das Ergebnis, wenn die Runde nach einem Ende zurückkommt: `rev` bleibt eingefroren.
    this.#publish(next, bindings, head, touched, true);
    return moved;
  }

  /** Vergleicht den neuen Stand mit dem letzten und sendet den Patch, wenn sich etwas Sichtbares änderte. */
  #publish(
    next: BacklogSnapshot,
    bindings: Map<string, string> | undefined,
    head: string,
    touched: string[],
    snapshotRound: boolean,
  ): void {
    if (this.#stopped) return;
    const table = entityTable(next, { bindings });
    const diff = diffTables(this.#table, table, touched);
    this.#snapshot = next;
    this.#table = table;
    // Eine reine Änderung der Bindungen hat mit den Actors der Issues nichts zu tun.
    const actors = snapshotRound ? this.#actors : new Map();
    if (snapshotRound) this.#actors = new Map();
    if (diff !== undefined) {
      this.#rev += 1;
      const patch: PatchJson = { rev: this.#rev, head, ...diff };
      const named = patchActors(patch, actors);
      if (named !== undefined) patch.actors = named;
      this.#buffer.push(patch);
      if (this.#buffer.length > LIVE_TIMING.buffer) this.#buffer.shift();
      this.#emit({ event: 'patch', data: patch }, this.#id());
      this.#loop?.afterPatch();
    }
  }

  async #refreshSync(): Promise<void> {
    let json: Record<string, unknown> | null;
    try {
      json = await syncJson(this.#ctx);
    } catch {
      return;
    }
    if (json === null || this.#stopped) return;
    const text = JSON.stringify(json);
    if (text === this.#sync?.text) return;
    this.#sync = { json, text };
    this.#emit({ event: 'sync', data: json }, this.#id());
  }

  /**
   * Beendet Watcher und Timer und meldet den letzten `rev` sofort an `onStop`; wartet danach die
   * laufende Runde ab, die nichts mehr sendet. Idempotent.
   */
  async stop(): Promise<void> {
    if (this.#stopped) return;
    this.#teardown();
    this.#onStop(this.#rev);
    await this.idle();
  }
}

/**
 * Alle `LiveBacklog`s eines Serverprozesses. `boot` sind 8 Hex-Zeichen Zufall je Prozess. Der Hub
 * merkt sich je Backlog den letzten `rev`: Ein neuer Watcher beginnt dahinter mit leerem Puffer,
 * sodass jede ältere Event-ID ein `reset` ergibt. Ein endender Watcher verlässt den Hub sofort; wer
 * danach `acquire` ruft, bekommt einen neuen.
 */
export class LiveHub {
  readonly boot: string;
  readonly #deps: LiveDeps;
  readonly #stderr: (text: string) => void;
  readonly #live = new Map<string, Promise<LiveBacklog>>();
  readonly #current = new Map<string, LiveBacklog>();
  readonly #lastRev = new Map<string, number>();
  #closed = false;

  constructor(opts: { boot?: string; deps?: LiveDeps; stderr: (text: string) => void }) {
    this.boot = opts.boot ?? randomBytes(4).toString('hex');
    this.#deps = opts.deps ?? {};
    this.#stderr = opts.stderr;
  }

  /** Der laufende Watcher des Backlogs, sonst ein neu gestarteter; ein Startfehler geht weiter. */
  acquire(backlog: string, context: () => Promise<ResolvedContext>): Promise<LiveBacklog> {
    const running = this.#live.get(backlog);
    if (running !== undefined) return running;
    const last = this.#lastRev.get(backlog);
    // `started` steht vor dem ersten `await` fest; die Rückfragen darauf laufen erst danach.
    let started!: Promise<LiveBacklog>;
    started = (async () => {
      const live = await LiveBacklog.start(await context(), {
        boot: this.boot,
        rev: last === undefined ? 0 : last + 1,
        deps: this.#deps,
        stderr: this.#stderr,
        onStop: (rev) => {
          this.#lastRev.set(backlog, rev);
          if (this.#live.get(backlog) === started) {
            this.#live.delete(backlog);
            this.#current.delete(backlog);
          }
        },
      });
      if (this.#closed) await live.stop();
      else if (this.#live.get(backlog) === started) this.#current.set(backlog, live);
      return live;
    })();
    this.#live.set(backlog, started);
    started.catch(() => {
      if (this.#live.get(backlog) === started) this.#live.delete(backlog);
    });
    return started;
  }

  /** Der Backlog-Snapshot des laufenden Watchers; ohne laufenden Watcher `undefined`. */
  snapshotOf(backlog: string): BacklogSnapshot | undefined {
    return this.#current.get(backlog)?.snapshot;
  }

  /** `rev` des laufenden Watchers, sonst der letzte gemerkte, sonst 0. */
  revOf(backlog: string): number {
    return this.#current.get(backlog)?.rev ?? this.#lastRev.get(backlog) ?? 0;
  }

  /** Beendet alle Watcher; spätere `acquire` beenden ihren Watcher sofort wieder. */
  async close(): Promise<void> {
    this.#closed = true;
    const all = [...this.#live.values()];
    await Promise.all(all.map(async (p) => (await p.catch(() => undefined))?.stop()));
  }
}
