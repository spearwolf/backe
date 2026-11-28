import type { JournalEvent, LoopState } from '@backe/loop/read-model-types.ts';
import type { LoopJson } from '@backe/ui/api.ts';
import { batch, createSignal, type Signal, SignalGroup } from '@spearwolf/signalize';
import { type Fetch, loopJournal } from './api-client.ts';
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

  readonly #json = new Map<string, string>();
  readonly #changed = new Map<string, Signal<number>>();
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
      if (mark && before !== undefined) this.#touch(id);
    }
    for (const key of gone) this.#json.delete(`${prefix}:${key}`);
    table.remove(gone);
    table.upsert(changed);
  }

  /** Ein neuer Stand aus dem Ereignis `loop`; alles in einem Batch. */
  apply(state: LoopJson): void {
    if (this.#disposed) return;
    batch(() => {
      this.#setIfChanged(this.instance, 'instance', state.instance);
      this.#setIfChanged(this.paused, 'paused', state.paused);
      this.#setIfChanged(this.orders, 'orders', state.orders);
      this.#setIfChanged(this.scope, 'scope', state.scope);
      this.#setIfChanged(this.workflows, 'workflows', state.workflows);
      this.#setIfChanged(this.limits, 'limits', state.limits);
      this.#setIfChanged(this.attention, 'attention', state.attention);
      this.#sync(this.slots, 'slot', state.slots, (s) => s.handle, true);
      this.#sync(this.queues, 'queue', state.queues, queueKey, true);
      this.#sync(this.runs, 'run', state.runs, (r) => r.id, true);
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
    return cap ? all.slice(0, JOURNAL_LIMIT) : all;
  }

  /** Neue Einträge aus `loop_journal` (älteste zuerst); doppelte IDs zählen einmal. */
  appendJournal(entries: readonly JournalEvent[]): void {
    if (this.#disposed || entries.length === 0) return;
    const known = new Set(this.journal.value.map((e) => e.id));
    batch(() => {
      this.journal.set(this.#merge(entries, true));
      for (const e of entries) if (!known.has(e.id)) this.#touch(`journal:${e.id}`);
    });
  }

  /** Ältere Einträge anhängen: `before` ist die kleinste bekannte ID (des Issues, falls gefiltert). */
  async loadMore(issue?: string): Promise<void> {
    const pool = this.journal.value.filter((e) => issue === undefined || e.issue === issue);
    const before = pool.length > 0 ? Math.min(...pool.map((e) => e.id)) : undefined;
    const page = await loopJournal(
      this.#backlog,
      {
        ...(issue !== undefined ? { issue } : {}),
        ...(before !== undefined ? { before } : {}),
      },
      this.#fetch,
    );
    if (this.#disposed) return;
    this.journal.set(this.#merge(page.events, false));
  }

  /** Nach dem `hello` eines Wiederverbindens: erste Seite holen und mit dem Bestand verschmelzen. */
  async resync(): Promise<void> {
    const page = await loopJournal(this.#backlog, {}, this.#fetch);
    if (this.#disposed) return;
    this.journal.set(this.#merge(page.events, true));
  }

  dispose(): void {
    this.#disposed = true;
    SignalGroup.delete(this);
  }
}
