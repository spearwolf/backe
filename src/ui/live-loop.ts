/**
 * Loop-Zustand für den Event-Stream von `backe ui` (`ui.md` §2.4.1 Punkt 6, §2.4.3): ein flacher
 * Watch auf `<BACKE_HOME>/loop/<backlog>/`, eine gehaltene lesende Verbindung, die nur
 * `PRAGMA data_version` fragt, und das Lesemodell der Backstube (`backstube.md` §2.14), gelesen
 * erst, wenn sich etwas geändert hat, über den Backlog-Snapshot, den der Server ohnehin hält. Wie
 * in `live.ts` setzen Anlässe nur Flags und Timer; eine einzige Schleife liest nacheinander. Kein
 * Lesefehler verlässt die Watch: Der letzte Stand bleibt, und der nächste Anlass liest erneut. SQL
 * und Schema bleiben in `src/loop/` (ADR-003); geladen wird es nur per `await import()`, damit
 * `node:sqlite` aus `cli.js` draußen bleibt.
 */
import { statSync } from 'node:fs';
import type { LockOptions } from '../context/lock.ts';
import type { Homes } from '../context/paths.ts';
import type { ResolvedContext } from '../context/resolve.ts';
import type { DataVersionProbe, JournalEvent, LoopPaths } from '../loop/index.ts';
import { fsWatch, unnamedSelf, type WatchFn } from '../services/watch.ts';
import type { BacklogSnapshot } from '../store/snapshot.ts';
import type { LoopJson, ServerEvent } from './api.ts';

/** Ruhe nach einer Änderung, bevor das Lesemodell neu gelesen wird (`ui.md` §2.4.1 Punkt 6). */
export const LOOP_DEBOUNCE_MS = 250;

/** So viele Journal-Einträge holt ein Lesen je Abfrage; mehr holt es in weiteren. */
const JOURNAL_PAGE = 500;

const loadLoop = () => import('../loop/index.ts');
type LoopModule = Awaited<ReturnType<typeof loadLoop>>;

/** Ob das Backlog eine Loop-Config hat; erst dann lohnt eine `LoopWatch`. */
export async function hasLoopConfig(homes: Homes, backlog: string): Promise<boolean> {
  const { loopPaths } = await loadLoop();
  return fileSignature(loopPaths(homes, backlog).config) !== undefined;
}

/**
 * Gerät, Inode, Geburtszeit, Größe und Änderungszeit einer Datei; `undefined`, wenn sie fehlt oder
 * sich nicht ansehen lässt. `identity` lässt Größe und Änderungszeit weg: Sie erkennt eine ersetzte
 * Datei, nicht eine beschriebene.
 */
function fileSignature(path: string): { identity: string; full: string } | undefined {
  try {
    const st = statSync(path, { bigint: true });
    const identity = `${st.dev}:${st.ino}:${st.birthtimeNs}`;
    return { identity, full: `${identity}:${st.size}:${st.mtimeNs}` };
  } catch {
    return undefined;
  }
}

export type LoopWatchOptions = {
  homes: Homes;
  backlog: string;
  /** Kontext, über dessen Arbeitskopie das Lesemodell das Backlog liest. */
  ctx: () => Promise<ResolvedContext>;
  /**
   * Der Backlog-Snapshot, den der `LiveBacklog` zuletzt ausgeliefert hat (`ui.md` §2.4.2); jedes
   * Lesen nimmt das Backlog daraus, statt es über `ctx` neu zu laden. Fehlt die Quelle oder
   * liefert sie nichts, lädt das Lesemodell selbst.
   */
  snapshot?: () => BacklogSnapshot | undefined;
  /** Test-Hook: Ersatz für `fs.watch`. */
  watch?: WatchFn;
  emit(event: ServerEvent): void;
  /** Test-Hook: Lebendprüfung der Instanz (`backstube.md` §2.9.1), etwa mit eigenem `isAlive`. */
  lock?: LockOptions;
};

export class LoopWatch {
  readonly #opts: LoopWatchOptions;
  readonly #loop: LoopModule;
  readonly #paths: LoopPaths;
  #handle: { close(): void } | undefined;
  #probe: DataVersionProbe | undefined;
  /** Identität von `state.db`, zu der `#probe` und `#lastId` gehören; `undefined` ohne Datei. */
  #dbIdentity: string | undefined;
  #version: number | undefined;
  #configSig: string | undefined;
  #current: { json: LoopJson; text: string } | undefined;
  /** Höchste ausgelieferte Journal-ID der aktuellen `state.db`. */
  #lastId = 0;
  /**
   * `state.db` wurde ersetzt: Das nächste `loop_journal` trägt `restart: true`, auch ohne Einträge,
   * damit Clients die Einträge der alten Datei verwerfen (`ui.md` §2.4.3).
   */
  #restart = false;
  /** Das letzte Lesen ist gescheitert: Der nächste Anlass liest erneut, auch ohne Änderung. */
  #failed = false;
  #readDue = false;
  #timer: ReturnType<typeof setTimeout> | undefined;
  /** Entprellt Datei-Ereignisse, bevor `#check` `data_version` fragt. */
  #eventTimer: ReturnType<typeof setTimeout> | undefined;
  #running: Promise<void> | undefined;
  #stopped = false;

  private constructor(opts: LoopWatchOptions, loop: LoopModule) {
    this.#opts = opts;
    this.#loop = loop;
    this.#paths = loop.loopPaths(opts.homes, opts.backlog);
  }

  /**
   * Beginnt zu beobachten und liest danach den Stand: erst der Watch, dann `data_version`, dann
   * Journal-Grenze und Lesemodell. Was dazwischen committet wird, meldet sich als Ereignis und
   * ändert `data_version`; nichts fällt in eine Lücke. Der gelesene Stand geht als `loop` an
   * `emit`. Ältere Journal-Einträge gehen nie hinaus; die holt der Client über `GET …/loop/journal`.
   */
  static async start(opts: LoopWatchOptions): Promise<LoopWatch> {
    const watch = new LoopWatch(opts, await loadLoop());
    try {
      await watch.#open();
    } catch (err) {
      watch.stop();
      throw err;
    }
    return watch;
  }

  async #open(): Promise<void> {
    const w = unnamedSelf(this.#opts.watch ?? fsWatch);
    this.#handle = w(this.#paths.dir, { recursive: false }, () => this.#onEvent());
    this.#dbIdentity = fileSignature(this.#paths.stateDb)?.identity;
    this.#configSig = fileSignature(this.#paths.config)?.full;
    this.#probe = this.#openProbe();
    this.#version = this.#probe?.version();
    try {
      const { events } = this.#loop.readJournalPage({ ...this.#source(), limit: 1 });
      this.#lastId = events[0]?.id ?? 0;
    } catch {
      // Kaputte Datei: Eine gültige entsteht neu (neue Identität) und zählt ihr Journal von vorn.
    }
    // Auch das erste Lesen läuft über die eine Schleife: Ein Ereignis währenddessen wird ihr
    // Nachlauf, kein zweites Lesen daneben, das ein älteres Ergebnis überholen könnte.
    this.#readDue = true;
    this.#kick();
    await this.idle();
  }

  #source(): { homes: Homes; backlog: string } {
    return { homes: this.#opts.homes, backlog: this.#opts.backlog };
  }

  #lock(): { lock?: LockOptions } {
    return this.#opts.lock === undefined ? {} : { lock: this.#opts.lock };
  }

  #openProbe(): DataVersionProbe | undefined {
    return this.#dbIdentity === undefined
      ? undefined
      : this.#loop.openDataVersionProbe(this.#paths.stateDb);
  }

  /** Der zuletzt gesendete Stand; `undefined` ohne Loop-Config oder bevor ein Lesen gelang. */
  current(): LoopJson | undefined {
    return this.#current?.json;
  }

  /**
   * Takt des Sicherheitsnetzes: wie ein Datei-Ereignis, dazu die Lebendprüfung der Instanz. Weicht
   * `instance` vom zuletzt gesendeten Stand ab (der Loop-Prozess ist gestorben, ohne zu
   * committen), liest es das Lesemodell neu.
   */
  poke(): void {
    this.#check(true);
  }

  /** Nach einem ausgelieferten Backlog-Patch: Umfang, Aufträge und `attention` hängen am Backlog. */
  afterPatch(): void {
    if (!this.#stopped) this.#schedule();
  }

  /**
   * Ein Datei-Ereignis fragt `data_version` erst, wenn das Verzeichnis die Entprellung lang ruhig
   * war. Sofort zu fragen verpasste Commits: inotify meldet die WAL-Frames, bevor SQLite den Commit
   * im `-shm` sichtbar macht, und dieses Sichtbarmachen geht per mmap, ohne eigenes Ereignis.
   */
  #onEvent(): void {
    if (this.#stopped) return;
    clearTimeout(this.#eventTimer);
    this.#eventTimer = setTimeout(() => this.#check(false), LOOP_DEBOUNCE_MS);
  }

  /**
   * Ein Anlass: Ist `state.db` ersetzt (andere Identität) oder verschwunden, öffnet es die Probe
   * neu; hat sich `data_version` oder die Config geändert oder scheiterte das letzte Lesen, liest
   * es neu: nach einem Datei-Ereignis sofort, denn `#onEvent` hat schon entprellt, im Takt nach der
   * Entprellung. Wirft nie: Der Aufrufer ist ein Timer.
   */
  #check(tick: boolean): void {
    if (this.#stopped) return;
    try {
      let changed = this.#failed;
      const identity = fileSignature(this.#paths.stateDb)?.identity;
      if (identity !== this.#dbIdentity) {
        this.#probe?.close();
        this.#probe = undefined;
        // Eine neue Datenbank beginnt ihr Journal von vorn; alle ihre Einträge sind neu.
        if (identity !== undefined) {
          this.#lastId = 0;
          this.#restart = true;
        }
        this.#dbIdentity = identity;
        changed = true;
      }
      this.#probe ??= this.#openProbe();
      const version = this.#probe?.version();
      if (version !== this.#version) {
        this.#version = version;
        changed = true;
      }
      const config = fileSignature(this.#paths.config)?.full;
      if (config !== this.#configSig) {
        this.#configSig = config;
        changed = true;
      }
      if (tick && !changed && this.#instanceMoved()) changed = true;
      if (changed && tick) this.#schedule();
      else if (changed) this.#readNow();
    } catch {
      // Ein Programmierfehler kostet nur diesen Blick; der nächste Takt sieht wieder hin.
    }
  }

  /** Ob `instance` vom gesendeten Stand abweicht; ohne gesendeten Stand nie. */
  #instanceMoved(): boolean {
    const sent = this.#current?.json.instance;
    if (sent === undefined) return false;
    try {
      const now = this.#loop.readLoopInstance({ ...this.#source(), ...this.#lock() });
      return JSON.stringify(now) !== JSON.stringify(sent);
    } catch {
      return false;
    }
  }

  #schedule(): void {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#readDue = true;
      this.#kick();
    }, LOOP_DEBOUNCE_MS);
  }

  #readNow(): void {
    clearTimeout(this.#timer);
    this.#readDue = true;
    this.#kick();
  }

  #kick(): void {
    if (this.#running !== undefined || this.#stopped || !this.#readDue) return;
    const run = (async () => {
      while (this.#readDue && !this.#stopped) {
        this.#readDue = false;
        await this.#read();
      }
    })();
    this.#running = run;
    void run.finally(() => {
      if (this.#running === run) this.#running = undefined;
    });
  }

  /**
   * Liest Lesemodell und neue Journal-Einträge und sendet, was sich geändert hat: `loop` nur bei
   * anderem JSON, `loop_journal` nur mit neuen Einträgen oder nach einer ersetzten `state.db`
   * (`restart: true`). Ohne Loop-Config gibt es keinen Stand und kein Ereignis. Scheitert es,
   * bleibt alles, wie es war.
   */
  async #read(): Promise<void> {
    let state: LoopJson | undefined;
    let entries: JournalEvent[];
    try {
      const ctx = await this.#opts.ctx();
      const snapshot = this.#opts.snapshot?.();
      state = await this.#loop.readLoopState({
        ...this.#source(),
        ctx,
        ...(snapshot === undefined ? {} : { snapshot }),
        ...this.#lock(),
      });
      entries = this.#journalSince(this.#lastId);
    } catch {
      this.#failed = true;
      return;
    }
    this.#failed = false;
    if (this.#stopped) return;
    if (state === undefined) {
      this.#current = undefined;
    } else {
      const text = JSON.stringify(state);
      if (text !== this.#current?.text) {
        this.#current = { json: state, text };
        this.#opts.emit({ event: 'loop', data: state });
      }
    }
    const last = entries.at(-1);
    if (last !== undefined) this.#lastId = last.id;
    if (last !== undefined || this.#restart) {
      const restart = this.#restart;
      this.#restart = false;
      this.#opts.emit({
        event: 'loop_journal',
        data: restart ? { entries, restart: true } : { entries },
      });
    }
  }

  #journalSince(after: number): JournalEvent[] {
    const out: JournalEvent[] = [];
    let from = after;
    for (;;) {
      const page = this.#loop.readJournalSince({
        ...this.#source(),
        after: from,
        limit: JOURNAL_PAGE,
      });
      out.push(...page);
      const last = page.at(-1);
      if (last === undefined || page.length < JOURNAL_PAGE) return out;
      from = last.id;
    }
  }

  /**
   * Wartet, bis kein Lesen mehr läuft, auch das erste beim Start; ein noch entprellender Anlass
   * zählt nicht.
   */
  async idle(): Promise<void> {
    while (this.#running !== undefined) await this.#running;
  }

  /** Schließt Watch, Probe und Timer; ein laufendes Lesen sendet danach nichts mehr. Idempotent. */
  stop(): void {
    this.#stopped = true;
    clearTimeout(this.#timer);
    clearTimeout(this.#eventTimer);
    this.#handle?.close();
    this.#probe?.close();
    this.#probe = undefined;
  }
}
