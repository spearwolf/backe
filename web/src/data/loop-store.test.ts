import type { JournalEvent, LoopState } from '@backe/loop/read-model-types.ts';
import { createEffect } from '@spearwolf/signalize';
import { describe, expect, it, vi } from 'vitest';
import { JOURNAL_LIMIT, LoopStore } from './loop-store.ts';

function state(over: Partial<LoopState> = {}): LoopState {
  return {
    instance: { running: true, host: 'h', pid: 1, last_tick: null },
    paused: { all: false, repos: [] },
    orders: [],
    workflows: { default: ['plan', 'build'] },
    limits: { review_rounds: 3, integrate_rounds: 2 },
    scope: ['main'],
    slots: [
      { handle: 'a', role: 'slot', issue: 'bk-1' },
      { handle: 'b', role: 'slot' },
    ],
    runs: [],
    rounds: [],
    queues: [{ repo: 'r', target: 'main', paused: false, pending: [] }],
    attention: [],
    ...over,
  };
}

function entry(id: number, issue: string | null = null): JournalEvent {
  return {
    id,
    tick: 1,
    issue,
    run: null,
    action: 'a',
    rule: 'r',
    status: 'succeeded',
    payload: null,
    created_at: 't',
  };
}

function pageFetch(pages: Array<{ events: JournalEvent[]; next_before?: number }>) {
  const urls: string[] = [];
  const fetch = vi.fn(async (url: string) => {
    urls.push(url);
    return new Response(JSON.stringify(pages.shift()));
  });
  return { fetch, urls };
}

describe('LoopStore.apply', () => {
  it('becomes present with the first state', () => {
    const s = new LoopStore();
    expect(s.present.value).toBe(false);
    s.apply(state());
    expect(s.present.value).toBe(true);
    expect(s.slots.keys.value).toEqual(['a', 'b']);
    expect(s.queues.keys.value).toEqual(['r:main']);
    expect(s.limits.value).toEqual({ review_rounds: 3, integrate_rounds: 2 });
  });

  it('wakes only the signals of changed slots', () => {
    const s = new LoopStore();
    s.apply(state());
    const a = vi.fn();
    const b = vi.fn();
    const keys = vi.fn();
    const scope = vi.fn();
    createEffect(() => {
      s.slots.get('a').get();
      a();
    });
    createEffect(() => {
      s.slots.get('b').get();
      b();
    });
    createEffect(() => {
      s.slots.keys.get();
      keys();
    });
    createEffect(() => {
      s.scope.get();
      scope();
    });
    s.apply(
      state({
        slots: [
          { handle: 'a', role: 'slot', issue: 'bk-1', phase: 'build' },
          { handle: 'b', role: 'slot' },
        ],
      }),
    );
    expect(a).toHaveBeenCalledTimes(2);
    expect(b).toHaveBeenCalledTimes(1);
    expect(keys).toHaveBeenCalledTimes(1);
    expect(scope).toHaveBeenCalledTimes(1);
  });

  it('drops vanished entries and counts changes in changedAt', () => {
    const s = new LoopStore();
    s.apply(state());
    expect(s.changedAt('slot:a').value).toBe(0);
    s.apply(state({ slots: [{ handle: 'a', role: 'slot', phase: 'x' }] }));
    expect(s.slots.keys.value).toEqual(['a']);
    expect(s.changedAt('slot:a').value).toBe(1);
    expect(s.changedAt('slot:b').value).toBe(0);
    s.apply(state({ slots: [{ handle: 'a', role: 'slot', phase: 'x' }] }));
    expect(s.changedAt('slot:a').value).toBe(1);
  });

  it('marks entries that newly appear after the first state', () => {
    const s = new LoopStore();
    s.apply(state());
    expect(s.changedAt('slot:a').value).toBe(0);
    s.apply(state({ slots: [{ handle: 'c', role: 'slot', issue: 'bk-9' }] }));
    expect(s.changedAt('slot:c').value).toBe(1);
  });

  it('groups rounds by issue', () => {
    const s = new LoopStore();
    const r = (round: number) => ({
      issue: 'bk-1',
      round,
      kind: 'conflict' as const,
      fingerprint: 'f',
      created_at: 't',
    });
    s.apply(state({ rounds: [r(1), r(2)] }));
    expect(s.rounds.get('bk-1').value?.rounds).toHaveLength(2);
  });
});

describe('LoopStore journal', () => {
  it('dedups by id, keeps newest first and caps at the limit', () => {
    const s = new LoopStore();
    s.appendJournal([entry(1), entry(2)]);
    s.appendJournal([entry(2), entry(3)]);
    expect(s.journal.value.map((e) => e.id)).toEqual([3, 2, 1]);
    expect(s.changedAt('journal:3').value).toBe(1);
    expect(s.changedAt('journal:2').value).toBe(1);
    const many = Array.from({ length: JOURNAL_LIMIT + 20 }, (_, i) => entry(i + 10));
    s.appendJournal(many);
    expect(s.journal.value).toHaveLength(JOURNAL_LIMIT);
    expect(s.journal.value[0]?.id).toBe(JOURNAL_LIMIT + 29);
  });

  it('loadMore appends older entries and follows next_before', async () => {
    const { fetch, urls } = pageFetch([
      { events: [entry(5), entry(4)], next_before: 4 },
      { events: [entry(3)] },
    ]);
    const s = new LoopStore('main', fetch);
    s.appendJournal([entry(7), entry(6)]);
    expect(s.hasMore().value).toBe(true);
    await s.loadMore();
    await s.loadMore();
    expect(urls).toEqual(['/api/b/main/loop/journal', '/api/b/main/loop/journal?before=4']);
    expect(s.journal.value.map((e) => e.id)).toEqual([7, 6, 5, 4, 3]);
    expect(s.hasMore().value).toBe(false);
    await s.loadMore();
    expect(urls).toHaveLength(2);
  });

  it('keeps one cursor per filter, also on an empty store', async () => {
    const { fetch, urls } = pageFetch([
      { events: [entry(3, 'bk-1')], next_before: 3 },
      { events: [entry(9), entry(8)], next_before: 8 },
    ]);
    const s = new LoopStore('main', fetch);
    await s.loadMore('bk-1');
    expect(s.hasMore('bk-1').value).toBe(true);
    await s.loadMore();
    expect(urls).toEqual(['/api/b/main/loop/journal?issue=bk-1', '/api/b/main/loop/journal']);
    expect(s.hasMore().value).toBe(true);
  });

  it('a double call while loading fetches once', async () => {
    const { fetch, urls } = pageFetch([{ events: [entry(1)] }]);
    const s = new LoopStore('main', fetch);
    const p1 = s.loadMore();
    const p2 = s.loadMore();
    expect(s.loading.value).toBe(true);
    await Promise.all([p1, p2]);
    expect(urls).toHaveLength(1);
    expect(s.loading.value).toBe(false);
  });

  it('a restarted journal (same id, other created_at) is discarded and refetched', async () => {
    const fresh = { ...entry(5), created_at: 'new' };
    const { fetch, urls } = pageFetch([{ events: [fresh] }]);
    const s = new LoopStore('main', fetch);
    s.appendJournal([entry(5), entry(4)]);
    s.appendJournal([fresh]);
    expect(s.journal.value.map((e) => e.id)).toEqual([5]);
    await vi.waitFor(() => expect(urls).toEqual(['/api/b/main/loop/journal']));
  });

  it('prunes changedAt of removed keys and capped journal ids', () => {
    const s = new LoopStore();
    s.apply(state());
    const before = s.changedAt('slot:b');
    s.apply(state({ slots: [{ handle: 'a', role: 'slot', issue: 'bk-1', phase: 'x' }] }));
    expect(s.changedAt('slot:b')).not.toBe(before);
    s.appendJournal([entry(1)]);
    s.appendJournal(Array.from({ length: JOURNAL_LIMIT }, (_, i) => entry(i + 2)));
    expect(s.changedAt('journal:1').value).toBe(0);
  });

  it('resync fills the gap after reconnecting', async () => {
    const { fetch, urls } = pageFetch([{ events: [entry(9), entry(8), entry(7), entry(2)] }]);
    const s = new LoopStore('main', fetch);
    s.appendJournal([entry(2), entry(1)]);
    await s.resync();
    expect(urls).toEqual(['/api/b/main/loop/journal']);
    expect(s.journal.value.map((e) => e.id)).toEqual([9, 8, 7, 2, 1]);
  });
});

describe('LoopStore.toJson', () => {
  it('is undefined before the first state and the whole state after it', () => {
    const s = new LoopStore();
    expect(s.toJson()).toBeUndefined();
    const rounds = [
      { issue: 'bk-1', round: 1, kind: 'conflict' as const, fingerprint: 'f1', created_at: 't1' },
      {
        issue: 'bk-1',
        round: 2,
        kind: 'verify_failed' as const,
        fingerprint: 'f2',
        created_at: 't2',
      },
    ];
    const next = state({ rounds });
    s.apply(next);
    expect(s.toJson()).toEqual(next);
    s.dispose();
  });

  it('follows a new state', () => {
    const s = new LoopStore();
    s.apply(state());
    const seen: (string[] | undefined)[] = [];
    const effect = createEffect(() => {
      seen.push(s.toJson()?.slots.map((x) => x.handle));
    });
    s.apply(state({ slots: [{ handle: 'c', role: 'reviewer' }] }));
    expect(seen).toEqual([['a', 'b'], ['c']]);
    effect.destroy();
    s.dispose();
  });
});
