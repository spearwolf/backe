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

/** Höchstens so viele Journal-Einträge hält der Client; ältere kommen über `loadMore`. */
export const JOURNAL_LIMIT = 500;

type Slot = LoopState['slots'][number];
type Queue = LoopState['queues'][number];
type Run = LoopState['runs'][number];
type Round = LoopState['rounds'][number];

export const queueKey = (q: Pick<Queue, 'repo' | 'target'>): string => `${q.repo}:${q.target}`;

/**
 * Clientzustand des Tabs Loop (ui.md §2.5, §2.18): Skalare als ein Signal, Slots, Queues und
 * Läufe als ein Signal je Eintrag plus Schlüsselliste (`EntityTable`). `apply` fasst nur die
 * Signale an, deren Inhalt sich ändert. `changedAt(key)` zählt je Schlüssel (`slot:<handle>`,
 * `queue:<repo>:<target>`, `run:<id>`, `journal:<id>`) hoch, wenn sich ein schon bekannter Eintrag
 * ändert oder ein Journal-Eintrag eintrifft; die Ansicht hebt ihn dann 1,5 s lang hervor (wie die
 * Backlog-Liste mit `HIGHLIGHT_MS`).
 */
export class LoopStore {
  readonly present = createSignal(false, { attach: this });
  readonly instance = createSignal<LoopState['instance'] | undefined>(undefined, { attach: this });
  readonly paused = createSignal<LoopState['paused'] | undefined>(undefined, { attach: this });
  readonly orders = createSignal<LoopState['orders']>([], { attach: this });
  readonly scope = createSignal<LoopState['scope']>([], { attach: this });
  readonly workflows = createSignal<LoopState['workflows']>({}, { attach: this });
  readonly limits = createSignal<LoopState['limits'] | undefined>(undefined, { attach: this });
  readonly attention = createSignal<LoopState['attention']>([], { attach: this });
  readonly slots = new EntityTable<Slot>((s) => s.handle, this);
  readonly queues = new EntityTable<Queue>(queueKey, this);
  readonly runs = new EntityTable<Run>((r) => r.id, this);
  /** Fehlgeschlagene Runden je Issue, in Serverreihenfolge. */
  readonly rounds = new EntityTable<{ issue: string; rounds: Round[] }>((r) => r.issue, this);
  /** Neueste zuerst. */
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
      const state = {
        orders: this.orders.get(),
        scope: this.scope.get(),
        workflows: this.workflows.get(),
        attention: this.attention.get(),
        slots: this.slots.list(),
        queues: this.queues.list(),
        runs: this.runs.list(),
        rounds: this.rounds.list().flatMap((r) => r.rounds),
      };
      if (instance === undefined || paused === undefined || limits === undefined) return undefined;
      return { instance, paused, limits, ...state };
    },
    { attach: this },
  );

  readonly #json = new Map<string, string>();
  readonly #changed = new Map<string, Signal<number>>();
  /** Seitenzeiger je Filter (`''` = alle, sonst die Issue-ID): `before` der nächsten Seite. */
  readonly #cursors = new Map<string, { before: number | undefined }>();
  readonly #more = new Map<string, Signal<boolean>>();
  readonly #inflight = new Map<string, Promise<void>>();
  readonly loading = createSignal(false, { attach: this });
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

  /** Gibt es ältere Einträge für den Filter? `true`, bis eine Seite das Ende gemeldet hat. */
  hasMore(issue?: string): Signal<boolean> {
    const key = issue ?? '';
    let s = this.#more.get(key);
    if (s === undefined) {
      s = createSignal(true, { attach: this });
      this.#more.set(key, s);
    }
    return s;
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

  /** Ein neuer Stand aus dem Ereignis `loop`; alles in einem Batch. */
  apply(state: LoopJson): void {
    if (this.#disposed) return;
    const mark = this.present.value;
    batch(() => {
      this.#setIfChanged(this.instance, 'instance', state.instance);
      this.#setIfChanged(this.paused, 'paused', state.paused);
      this.#setIfChanged(this.orders, 'orders', state.orders);
      this.#setIfChanged(this.scope, 'scope', state.scope);
      this.#setIfChanged(this.workflows, 'workflows', state.workflows);
      this.#setIfChanged(this.limits, 'limits', state.limits);
      this.#setIfChanged(this.attention, 'attention', state.attention);
      this.#sync(this.slots, 'slot', state.slots, (s) => s.handle, mark);
      this.#sync(this.queues, 'queue', state.queues, queueKey, mark);
      this.#sync(this.runs, 'run', state.runs, (r) => r.id, mark);
      const byIssue = new Map<string, Round[]>();
      for (const r of state.rounds) byIssue.set(r.issue, [...(byIssue.get(r.issue) ?? []), r]);
      const rounds = [...byIssue].map(([issue, list]) => ({ issue, rounds: list }));
      this.#sync(this.rounds, 'round', rounds, (r) => r.issue, false);
      if (!this.present.value) this.present.set(true);
    });
  }

  #merge(entries: readonly JournalEvent[], cap: boolean): JournalEvent[] {
    const byId = new Map<number, JournalEvent>();
    for (const e of this.journal.value) byId.set(e.id, e);
    for (const e of entries) byId.set(e.id, e);
    const all = [...byId.values()].sort((a, b) => b.id - a.id);
    if (!cap) return all;
    for (const e of all.slice(JOURNAL_LIMIT)) this.#prune(`journal:${e.id}`);
    return all.slice(0, JOURNAL_LIMIT);
  }

  /** Dieselbe ID mit anderem `created_at`: Der Server hat sein Journal neu begonnen. */
  #restarted(entries: readonly JournalEvent[]): boolean {
    const known = new Map(this.journal.value.map((e) => [e.id, e.created_at]));
    return entries.some((e) => known.has(e.id) && known.get(e.id) !== e.created_at);
  }

  #resetJournal(): void {
    for (const e of this.journal.value) this.#prune(`journal:${e.id}`);
    this.journal.set([]);
    this.#cursors.clear();
    for (const s of this.#more.values()) s.set(true);
  }

  #setCursor(issue: string | undefined, next: number | undefined): void {
    this.#cursors.set(issue ?? '', { before: next });
    this.hasMore(issue).set(next !== undefined);
  }

  /** Neue Einträge aus `loop_journal` (älteste zuerst); doppelte IDs zählen einmal. */
  appendJournal(entries: readonly JournalEvent[]): void {
    if (this.#disposed || entries.length === 0) return;
    const restarted = this.#restarted(entries);
    const known = new Set(this.journal.value.map((e) => e.id));
    batch(() => {
      if (restarted) this.#resetJournal();
      this.journal.set(this.#merge(entries, true));
      for (const e of entries) if (restarted || !known.has(e.id)) this.#touch(`journal:${e.id}`);
    });
    if (restarted) this.resync().catch(() => {});
  }

  /**
   * Ältere Einträge anhängen. Der Zeiger gehört zum Filter und kommt aus `next_before` der
   * letzten Seite, nicht aus dem Bestand: Einträge anderer Filter dürfen ihn nicht verschieben.
   * Ein zweiter Aufruf während des Ladens teilt sich dessen Anfrage.
   */
  loadMore(issue?: string): Promise<void> {
    const key = issue ?? '';
    const running = this.#inflight.get(key);
    if (running !== undefined) return running;
    const cursor = this.#cursors.get(key);
    if (cursor !== undefined && cursor.before === undefined) return Promise.resolve();
    const run = (async () => {
      try {
        const page = await loopJournal(
          this.#backlog,
          {
            ...(issue !== undefined ? { issue } : {}),
            ...(cursor?.before !== undefined ? { before: cursor.before } : {}),
          },
          this.#fetch,
        );
        if (this.#disposed) return;
        batch(() => {
          if (this.#restarted(page.events)) this.#resetJournal();
          this.journal.set(this.#merge(page.events, false));
          this.#setCursor(issue, page.next_before);
        });
      } finally {
        this.#inflight.delete(key);
        this.loading.set(this.#inflight.size > 0);
      }
    })();
    this.#inflight.set(key, run);
    this.loading.set(true);
    return run;
  }

  /** Nach dem `hello` eines Wiederverbindens: erste Seite holen und mit dem Bestand verschmelzen. */
  async resync(): Promise<void> {
    const page = await loopJournal(this.#backlog, {}, this.#fetch);
    if (this.#disposed) return;
    batch(() => {
      if (this.#restarted(page.events)) this.#resetJournal();
      this.journal.set(this.#merge(page.events, true));
      // Eine womöglich offene Lücke holt `loadMore` über den neuen Zeiger nach; Merge dedupliziert.
      this.#cursors.clear();
      for (const s of this.#more.values()) s.set(true);
      this.#setCursor(undefined, page.next_before);
    });
  }

  dispose(): void {
    this.#disposed = true;
    SignalGroup.delete(this);
  }
}
