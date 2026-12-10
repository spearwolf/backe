import type { JournalEvent, LoopState } from '@backe/loop/read-model-types.ts';
import type { LoopJson } from '@backe/ui/api.ts';
import {
  batch,
  createMemo,
  createSignal,
  type Signal,
  SignalGroup,
  type SignalReader,
} from '@spearwolf/signalize';
import { ApiError, type Fetch, loopJournal, loopState } from './api-client.ts';
import { EntityTable } from './store.ts';

/** So viele Journal-Einträge hält der Client; ältere kommen über `loadMore`. */
export const JOURNAL_LIMIT = 500;

type Slot = LoopState['slots'][number];
type Queue = LoopState['queues'][number];
type Run = LoopState['runs'][number];
type Merge = LoopState['merges'][number];
type Round = LoopState['rounds'][number];

export const queueKey = (q: Pick<Queue, 'repo' | 'target'>): string => `${q.repo}:${q.target}`;

const NONE = Number.POSITIVE_INFINITY;
const END = Number.NEGATIVE_INFINITY;

/**
 * Clientzustand des Tabs Loop (ui.md §2.5, §2.18): Skalare als ein Signal, Slots, Queues und
 * Läufe als ein Signal je Eintrag plus Schlüsselliste (`EntityTable`). `apply` fasst nur die
 * Signale an, deren Inhalt sich ändert. `changedAt(key)` zählt je Schlüssel (`slot:<handle>`,
 * `queue:<repo>:<target>`, `run:<id>`, `journal:<id>`) hoch, wenn sich ein schon bekannter Eintrag
 * ändert oder ein Journal-Eintrag eintrifft; die Ansicht hebt ihn dann 1,5 s lang hervor (wie die
 * Backlog-Liste mit `HIGHLIGHT_MS`).
 *
 * Das Journal ist eine Liste aller geladenen Einträge. Je Filter (`''` = alle, sonst die Issue-ID)
 * gibt es eine Untergrenze: Ab ihr aufwärts kennt der Client jeden Eintrag des Filters, und sie ist
 * der Seitenzeiger (`before`) der nächsten Seite. `rows` zeigt nur, was über der Grenze liegt; so
 * entsteht weder eine Lücke noch eine Zeitleiste, in der ältere Einträge nur eines Issues stehen.
 */
export class LoopStore {
  readonly present = createSignal(false, { attach: this });
  readonly instance = createSignal<LoopState['instance'] | undefined>(undefined, { attach: this });
  readonly paused = createSignal<LoopState['paused'] | undefined>(undefined, { attach: this });
  readonly orders = createSignal<LoopState['orders']>([], { attach: this });
  readonly shift = createSignal<LoopState['shift']>(undefined, { attach: this });
  readonly shifts = createSignal<LoopState['shifts']>([], { attach: this });
  readonly scope = createSignal<LoopState['scope']>([], { attach: this });
  readonly workflows = createSignal<LoopState['workflows']>({}, { attach: this });
  readonly integrateTargets = createSignal<LoopState['integrate_targets']>({}, { attach: this });
  readonly integrateReturns = createSignal<LoopState['integrate_returns']>({}, { attach: this });
  readonly issueWorkflows = createSignal<LoopState['issue_workflows']>({}, { attach: this });
  readonly limits = createSignal<LoopState['limits'] | undefined>(undefined, { attach: this });
  readonly attention = createSignal<LoopState['attention']>([], { attach: this });
  readonly triaged = createSignal<LoopState['triaged']>([], { attach: this });
  readonly slots = new EntityTable<Slot>((s) => s.handle, this);
  readonly queues = new EntityTable<Queue>(queueKey, this);
  readonly runs = new EntityTable<Run>((r) => r.id, this);
  readonly merges = new EntityTable<Merge>((m) => String(m.id), this);
  /** Fehlgeschlagene Runden je Issue, in Serverreihenfolge. */
  readonly rounds = new EntityTable<{ issue: string; rounds: Round[] }>((r) => r.issue, this);
  /** Alle geladenen Einträge, neueste zuerst; die Ansicht liest `rows`. */
  readonly journal = createSignal<readonly JournalEvent[]>([], { attach: this });

  /**
   * Der ganze Stand als `LoopJson` für Graph und Liste (`loop-model.ts`), neu bei jeder Änderung
   * eines Signals; `undefined` vor dem ersten Stand.
   */
  readonly toJson: SignalReader<LoopJson | undefined> = createMemo(
    (): LoopJson | undefined => {
      const instance = this.instance.get();
      const paused = this.paused.get();
      const limits = this.limits.get();
      const shift = this.shift.get();
      const state = {
        ...(shift === undefined ? {} : { shift }),
        shifts: this.shifts.get(),
        orders: this.orders.get(),
        scope: this.scope.get(),
        workflows: this.workflows.get(),
        integrate_targets: this.integrateTargets.get(),
        integrate_returns: this.integrateReturns.get(),
        issue_workflows: this.issueWorkflows.get(),
        attention: this.attention.get(),
        triaged: this.triaged.get(),
        slots: this.slots.list(),
        queues: this.queues.list(),
        runs: this.runs.list(),
        merges: this.merges.list(),
        rounds: this.rounds.list().flatMap((r) => r.rounds),
      };
      if (instance === undefined || paused === undefined || limits === undefined) return undefined;
      return { instance, paused, limits, ...state };
    },
    { attach: this },
  );

  readonly #json = new Map<string, string>();
  readonly #changed = new Map<string, Signal<number>>();
  /**
   * Untergrenze je Filter. Fehlt sie, kennt der Filter nichts Eigenes (ein Issue erbt dann die von
   * `''`); `END` heißt: alles geladen.
   */
  readonly #floors = createSignal<ReadonlyMap<string, number>>(new Map(), { attach: this });
  /** Filter, für die schon eine Seite kam; `ensure` lädt nur für die anderen. */
  readonly #paged = new Set<string>();
  readonly #more = new Map<string, Signal<boolean>>();
  readonly #rows = new Map<string, SignalReader<readonly JournalEvent[]>>();
  readonly #inflight = new Map<string, Promise<void>>();
  /** So viele Einträge hält der Client; was »Mehr« lädt, hebt die Grenze bis zum Neubeginn. */
  #limit = JOURNAL_LIMIT;
  readonly loading = createSignal(false, { attach: this });
  /**
   * Zählt jeden Neubeginn des Journals hoch (Neustart, Lücke nach dem Wiederverbinden). Antworten
   * auf Anfragen von davor verwirft der Store; die Ansicht lädt danach die erste Seite ihres
   * Filters neu (`ensure`).
   */
  readonly generation = createSignal(0, { attach: this });
  readonly #backlog: string;
  readonly #fetch: Fetch | undefined;
  #disposed = false;

  constructor(backlog = '', fetch?: Fetch) {
    this.#backlog = backlog;
    this.#fetch = fetch;
  }

  changedAt(key: string): Signal<number> {
    let s = this.#changed.get(key);
    if (s === undefined) {
      s = createSignal(0, { attach: this });
      this.#changed.set(key, s);
    }
    return s;
  }

  /** Gibt es ältere Einträge für den Filter? `true`, bis seine Untergrenze das Ende erreicht. */
  hasMore(issue?: string): Signal<boolean> {
    const key = issue ?? '';
    let s = this.#more.get(key);
    if (s === undefined) {
      s = createSignal(this.#floorOf(key) !== END, { attach: this });
      this.#more.set(key, s);
    }
    return s;
  }

  /**
   * Die Zeilen eines Filters, neueste zuerst, nur ab seiner Untergrenze. Ein Issue-Filter sieht
   * auch, was die Seiten ohne Filter geladen haben; ohne Filter fehlen dagegen ältere Einträge, die
   * nur die Seiten eines Issues brachten.
   */
  rows(issue?: string): SignalReader<readonly JournalEvent[]> {
    const key = issue ?? '';
    let rows = this.#rows.get(key);
    if (rows === undefined) {
      rows = createMemo(
        (): readonly JournalEvent[] => {
          const floor = this.#floorOf(key, this.#floors.get());
          return this.journal
            .get()
            .filter((e) => e.id >= floor && (issue === undefined || e.issue === issue));
        },
        { attach: this },
      );
      this.#rows.set(key, rows);
    }
    return rows;
  }

  /** Untergrenze, ab der die Ansicht des Filters vollständig ist; ein Issue erbt die von `''`. */
  #floorOf(key: string, floors: ReadonlyMap<string, number> = this.#floors.value): number {
    const all = floors.get('') ?? NONE;
    return key === '' ? all : Math.min(all, floors.get(key) ?? NONE);
  }

  #setFloors(next: ReadonlyMap<string, number>): void {
    this.#floors.set(next);
    for (const [key, more] of this.#more) more.set(this.#floorOf(key, next) !== END);
  }

  #setFloor(key: string, floor: number): void {
    this.#setFloors(new Map(this.#floors.value).set(key, floor));
  }

  #prune(key: string): void {
    const s = this.#changed.get(key);
    if (s === undefined) return;
    this.#changed.delete(key);
    s.destroy();
  }

  #touch(key: string): void {
    const s = this.changedAt(key);
    s.set(s.value + 1);
  }

  #setIfChanged<T>(slot: Signal<T>, name: string, next: T): void {
    const raw = JSON.stringify(next);
    if (this.#json.get(name) === raw) return;
    this.#json.set(name, raw);
    slot.set(next);
  }

  #sync<T extends object>(
    table: EntityTable<T>,
    prefix: string,
    items: readonly T[],
    keyOf: (item: T) => string,
    mark: boolean,
  ): void {
    const next = new Map(items.map((item) => [keyOf(item), item]));
    const gone = table.keys.value.filter((k) => !next.has(k));
    const changed: T[] = [];
    for (const [key, item] of next) {
      const id = `${prefix}:${key}`;
      const raw = JSON.stringify(item);
      const before = this.#json.get(id);
      if (before === raw) continue;
      this.#json.set(id, raw);
      changed.push(item);
      if (mark) this.#touch(id);
    }
    for (const key of gone) {
      this.#json.delete(`${prefix}:${key}`);
      this.#prune(`${prefix}:${key}`);
    }
    table.remove(gone);
    table.upsert(changed);
  }

  /**
   * Fragt den Loop-Zustand einmal ab, für eine Route, die vor dem ersten Ereignis `loop` geöffnet
   * wird: 200 wird angewendet (`true`), 404 heißt, das Backlog hat keinen Loop (`false`); jeder
   * andere Fehler wird geworfen.
   */
  async probe(): Promise<boolean> {
    try {
      const state = await loopState(this.#backlog, this.#fetch);
      this.apply(state);
      return true;
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 404) return false;
      throw cause;
    }
  }

  /**
   * Zustand einer Schicht per ID; `undefined` bei 404. Der Store selbst bleibt beim Live-Zustand:
   * Die Antwort geht nur an den Aufrufer (ui.md §2.18).
   */
  async fetchShift(id: string): Promise<LoopJson | undefined> {
    try {
      return await loopState(this.#backlog, this.#fetch, id);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 404) return undefined;
      throw cause;
    }
  }

  /** Ein neuer Stand aus dem Ereignis `loop`; alles in einem Batch. */
  apply(state: LoopJson): void {
    if (this.#disposed) return;
    const mark = this.present.value;
    batch(() => {
      this.#setIfChanged(this.instance, 'instance', state.instance);
      this.#setIfChanged(this.paused, 'paused', state.paused);
      this.#setIfChanged(this.orders, 'orders', state.orders);
      this.#setIfChanged(this.shift, 'shift', state.shift);
      this.#setIfChanged(this.shifts, 'shifts', state.shifts);
      this.#setIfChanged(this.scope, 'scope', state.scope);
      this.#setIfChanged(this.workflows, 'workflows', state.workflows);
      this.#setIfChanged(this.integrateTargets, 'integrate_targets', state.integrate_targets);
      this.#setIfChanged(this.integrateReturns, 'integrate_returns', state.integrate_returns);
      this.#setIfChanged(this.issueWorkflows, 'issue_workflows', state.issue_workflows);
      this.#setIfChanged(this.limits, 'limits', state.limits);
      this.#setIfChanged(this.attention, 'attention', state.attention);
      this.#setIfChanged(this.triaged, 'triaged', state.triaged);
      this.#sync(this.slots, 'slot', state.slots, (s) => s.handle, mark);
      this.#sync(this.queues, 'queue', state.queues, queueKey, mark);
      this.#sync(this.runs, 'run', state.runs, (r) => r.id, mark);
      this.#sync(this.merges, 'merge', state.merges, (m) => String(m.id), mark);
      const byIssue = new Map<string, Round[]>();
      for (const r of state.rounds) byIssue.set(r.issue, [...(byIssue.get(r.issue) ?? []), r]);
      const rounds = [...byIssue].map(([issue, list]) => ({ issue, rounds: list }));
      this.#sync(this.rounds, 'round', rounds, (r) => r.issue, false);
      if (!this.present.value) this.present.set(true);
    });
  }

  /**
   * Verschmilzt Einträge mit dem Bestand, neueste zuerst. Mit `cap` schneidet es auf `#limit`; die
   * Untergrenzen aller Filter rücken dann auf den ältesten behaltenen Eintrag, damit keine Ansicht
   * eine Lücke zeigt und »Mehr« dort weiterlädt.
   */
  #merge(entries: readonly JournalEvent[], cap: boolean): JournalEvent[] {
    const byId = new Map<number, JournalEvent>();
    for (const e of this.journal.value) byId.set(e.id, e);
    for (const e of entries) byId.set(e.id, e);
    const all = [...byId.values()].sort((a, b) => b.id - a.id);
    if (!cap || all.length <= this.#limit) return all;
    const kept = all.slice(0, this.#limit);
    for (const e of all.slice(this.#limit)) this.#prune(`journal:${e.id}`);
    const cut = (kept.at(-1) as JournalEvent).id;
    const floors = new Map(this.#floors.value);
    for (const [key, floor] of floors) if (floor < cut) floors.set(key, cut);
    this.#setFloors(floors);
    return kept;
  }

  /** Dieselbe ID mit anderem `created_at`: Der Server hat sein Journal neu begonnen. */
  #restarted(entries: readonly JournalEvent[]): boolean {
    const known = new Map(this.journal.value.map((e) => [e.id, e.created_at]));
    return entries.some((e) => known.has(e.id) && known.get(e.id) !== e.created_at);
  }

  /**
   * Die neueste Seite ohne Filter liegt unter dem neuesten Eintrag, den der Client vor der Anfrage
   * kannte (`top`): Das Journal hat mit neuen IDs neu begonnen, ohne dass sich eine ID überschneidet.
   */
  #behind(newest: readonly JournalEvent[], top: number | undefined): boolean {
    return top !== undefined && (newest[0]?.id ?? END) < top;
  }

  /** Neubeginn: Laufende Anfragen zählen nicht mehr. */
  #bump(): void {
    this.#inflight.clear();
    this.loading.set(false);
    this.generation.set(this.generation.value + 1);
  }

  #resetJournal(): void {
    for (const e of this.journal.value) this.#prune(`journal:${e.id}`);
    this.journal.set([]);
    this.#limit = JOURNAL_LIMIT;
    this.#paged.clear();
    this.#setFloors(new Map());
    this.#bump();
  }

  /**
   * Neue Einträge aus `loop_journal` (älteste zuerst); doppelte IDs zählen einmal. Mit `restart`
   * (ui.md §2.4.3) verwirft es vorher alle Einträge und Untergrenzen und lädt danach die Seite unter
   * den neuen Einträgen. Live-Einträge schließen lückenlos an alles an, was seit dem Verbinden kam:
   * Hat die Ansicht ohne Filter noch keine Untergrenze, beginnt sie bei ihnen.
   */
  appendJournal(entries: readonly JournalEvent[], opts: { restart?: boolean } = {}): void {
    if (this.#disposed) return;
    // Ein neuer Serverprozess auf einer ersetzten Datei meldet keinen Neustart; die IDs verraten ihn.
    const restart = opts.restart === true || this.#restarted(entries);
    if (entries.length === 0 && !restart) return;
    const known = new Set(this.journal.value.map((e) => e.id));
    batch(() => {
      if (restart) this.#resetJournal();
      if (entries.length === 0) return;
      if (!this.#floors.value.has('')) this.#setFloor('', Math.min(...entries.map((e) => e.id)));
      this.journal.set(this.#merge(entries, true));
      for (const e of entries) if (restart || !known.has(e.id)) this.#touch(`journal:${e.id}`);
    });
    if (restart) this.loadMore().catch(() => {});
  }

  /**
   * Lädt die erste Seite eines Filters, für den noch keine kam: beim Öffnen des Journals, beim
   * Wechsel des Filters und nach einem Neubeginn. Ist schon alles bekannt, fragt es nichts.
   */
  ensure(issue?: string): Promise<void> {
    const key = issue ?? '';
    if (this.#paged.has(key) || this.#floorOf(key) === END) return Promise.resolve();
    return this.loadMore(issue);
  }

  /**
   * Ältere Einträge anhängen: die Seite unter der Untergrenze des Filters, ohne Untergrenze die
   * neueste. Die neue Grenze kommt aus `next_before`, nicht aus dem Bestand: Einträge anderer Filter
   * verschieben sie nicht. Ein zweiter Aufruf während des Ladens teilt sich dessen Anfrage; eine
   * Antwort nach einem Neubeginn zählt nicht.
   */
  loadMore(issue?: string): Promise<void> {
    const key = issue ?? '';
    const running = this.#inflight.get(key);
    if (running !== undefined) return running;
    const floor = this.#floorOf(key);
    if (floor === END) return Promise.resolve();
    const before = floor === NONE ? undefined : floor;
    const top = key === '' && before === undefined ? this.journal.value[0]?.id : undefined;
    const generation = this.generation.value;
    // Vor dem ersten `await` belegt; `finally` vergleicht damit.
    let run!: Promise<void>;
    run = (async () => {
      try {
        const page = await loopJournal(
          this.#backlog,
          {
            ...(issue !== undefined ? { issue } : {}),
            ...(before !== undefined ? { before } : {}),
          },
          this.#fetch,
        );
        if (this.#disposed || generation !== this.generation.value) return;
        if (this.#restarted(page.events) || this.#behind(page.events, top)) {
          batch(() => this.#resetJournal());
          this.loadMore().catch(() => {});
          return;
        }
        batch(() => {
          this.journal.set(this.#merge(page.events, false));
          // Was »Mehr« holt, schneidet der nächste Live-Eintrag nicht wieder ab.
          this.#limit = Math.max(this.#limit, this.journal.value.length);
          this.#paged.add(key);
          this.#setFloor(key, page.next_before ?? END);
        });
      } finally {
        if (this.#inflight.get(key) === run) {
          this.#inflight.delete(key);
          this.loading.set(this.#inflight.size > 0);
        }
      }
    })();
    this.#inflight.set(key, run);
    this.loading.set(true);
    return run;
  }

  /**
   * Nach dem `hello` eines Wiederverbindens: die neueste Seite holen und mit dem Bestand
   * verschmelzen. Reicht sie bis in die lückenlose Ansicht ohne Filter, bleiben alle Untergrenzen.
   * Sonst fehlt dazwischen etwas: Die Ansicht ohne Filter beginnt dann bei der Seite, die
   * Issue-Filter verlieren ihre Grenze und laden neu. Endet die Seite unter dem neuesten bekannten
   * Eintrag oder überschneidet sich eine ID mit anderem `created_at`, hat das Journal neu begonnen.
   */
  async resync(): Promise<void> {
    const all = this.#floorOf('');
    const top = this.journal.value[0]?.id;
    const known = top !== undefined && top >= all ? top : END;
    const generation = this.generation.value;
    const page = await loopJournal(this.#backlog, {}, this.#fetch);
    if (this.#disposed || generation !== this.generation.value) return;
    if (this.#restarted(page.events) || this.#behind(page.events, top)) {
      batch(() => this.#resetJournal());
      await this.loadMore();
      return;
    }
    batch(() => {
      const next = page.next_before ?? END;
      if (next <= known) {
        this.#setFloor('', Math.min(all, next));
      } else {
        this.#paged.clear();
        this.#setFloors(new Map([['', next]]));
        this.#bump();
      }
      this.#paged.add('');
      this.journal.set(this.#merge(page.events, true));
    });
  }

  dispose(): void {
    this.#disposed = true;
    SignalGroup.delete(this);
  }
}
