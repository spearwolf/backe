import type { JournalEvent, LoopState } from '@backe/loop/read-model-types.ts';
import { createEffect } from '@spearwolf/signalize';
import { describe, expect, it, vi } from 'vitest';
import { JOURNAL_LIMIT, LoopStore } from './loop-store.ts';

function state(over: Partial<LoopState> = {}): LoopState {
  return {
    instance: { running: true, host: 'h', pid: 1, last_tick: null },
    paused: { all: false, repos: [] },
    shifts: [],
    orders: [],
    triaged: [],
    workflows: { default: ['plan', 'review', 'merge'] },
    integrate_targets: { default: 'review' },
    integrate_returns: {},
    issue_workflows: {},
    limits: { review_rounds: 3, integrate_rounds: 2 },
    scope: ['main'],
    slots: [
      { handle: 'a', role: 'slot', issue: 'bk-1' },
      { handle: 'b', role: 'slot' },
    ],
    runs: [],
    merges: [],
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

  it('apply syncs merges', () => {
    const s = new LoopStore();
    const merge = (id: number, status: 'pending' | 'merged') => ({
      id,
      issue: 'bk-1',
      kind: 'issue' as const,
      repo: 'r',
      target: 'main',
      status,
      created_at: 't',
      updated_at: 't',
    });
    s.apply(state({ merges: [merge(1, 'pending'), merge(2, 'pending')] }));
    expect(s.merges.keys.value).toEqual(['1', '2']);
    s.apply(state({ merges: [merge(1, 'merged')] }));
    expect(s.merges.keys.value).toEqual(['1']);
    expect(s.merges.get('1').value?.status).toBe('merged');
    expect(s.toJson()?.merges).toEqual([merge(1, 'merged')]);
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
    // Die Live-Einträge sind lückenlos: Die erste Seite beginnt unter ihnen.
    expect(urls).toEqual([
      '/api/b/main/loop/journal?before=6',
      '/api/b/main/loop/journal?before=4',
    ]);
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
    await vi.waitFor(() => expect(urls).toEqual(['/api/b/main/loop/journal?before=5']));
  });

  it('restart from loop_journal drops entries and floors, then loads below the new entries', async () => {
    const { fetch, urls } = pageFetch([
      { events: [entry(9), entry(8)], next_before: 8 },
      { events: [] },
    ]);
    const s = new LoopStore('main', fetch);
    s.appendJournal([entry(10)]);
    await s.loadMore();
    expect(
      s
        .rows()()
        .map((e) => e.id),
    ).toEqual([10, 9, 8]);
    const generation = s.generation.value;
    s.appendJournal([entry(2), entry(1)], { restart: true });
    expect(s.journal.value.map((e) => e.id)).toEqual([2, 1]);
    expect(s.generation.value).toBe(generation + 1);
    await vi.waitFor(() => expect(urls.at(-1)).toBe('/api/b/main/loop/journal?before=1'));
    await vi.waitFor(() => expect(s.hasMore().value).toBe(false));
    expect(
      s
        .rows()()
        .map((e) => e.id),
    ).toEqual([2, 1]);
  });

  it('restart without entries empties the journal and loads the first page', async () => {
    const { fetch, urls } = pageFetch([{ events: [entry(1)] }]);
    const s = new LoopStore('main', fetch);
    s.appendJournal([entry(7)]);
    s.appendJournal([], { restart: true });
    expect(s.journal.value).toEqual([]);
    await vi.waitFor(() => expect(s.journal.value.map((e) => e.id)).toEqual([1]));
    expect(urls).toEqual(['/api/b/main/loop/journal']);
  });

  it('a page asked for before a restart is ignored when it comes back', async () => {
    const urls: string[] = [];
    let release: (r: Response) => void = () => {};
    const reply = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body)));
    const fetch = vi.fn((url: string) => {
      urls.push(url);
      if (urls.length === 1) return new Promise<Response>((resolve) => (release = resolve));
      if (urls.length === 2) return reply({ events: [entry(2, 'bk-1')], next_before: 2 });
      return reply({ events: [] });
    });
    const s = new LoopStore('main', fetch);
    s.appendJournal([entry(50, 'bk-1')]);
    const stale = s.loadMore('bk-1');
    s.appendJournal([entry(3)], { restart: true });
    await vi.waitFor(() => expect(s.journal.value.map((e) => e.id)).toEqual([3, 2]));
    // Die alte Anfrage blockiert den Filter nicht mehr: Er fragt neu, unter der neuen Grenze.
    await s.loadMore('bk-1');
    release(new Response(JSON.stringify({ events: [entry(40, 'bk-1')], next_before: 40 })));
    await stale;
    expect(urls).toEqual([
      '/api/b/main/loop/journal?issue=bk-1&before=50',
      '/api/b/main/loop/journal?before=3',
      '/api/b/main/loop/journal?issue=bk-1&before=2',
    ]);
    expect(s.journal.value.map((e) => e.id)).toEqual([3, 2]);
    expect(s.hasMore('bk-1').value).toBe(false);
    expect(s.loading.value).toBe(false);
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

  it('ensure loads the first page once, without a live event', async () => {
    const { fetch, urls } = pageFetch([{ events: [entry(3), entry(2)], next_before: 2 }]);
    const s = new LoopStore('main', fetch);
    expect(s.rows()()).toEqual([]);
    await s.ensure();
    await s.ensure();
    expect(urls).toEqual(['/api/b/main/loop/journal']);
    expect(
      s
        .rows()()
        .map((e) => e.id),
    ).toEqual([3, 2]);
    expect(s.hasMore().value).toBe(true);
  });

  it('ensure for an issue loads its first page below the known range', async () => {
    const { fetch, urls } = pageFetch([
      { events: [] },
      { events: [entry(4, 'bk-1')], next_before: 4 },
    ]);
    const s = new LoopStore('main', fetch);
    s.appendJournal([entry(8, 'bk-1'), entry(9)]);
    await s.ensure();
    // Alles ohne Filter ist geladen: Auch das Issue kennt dann alles und fragt nicht.
    await s.ensure('bk-1');
    expect(urls).toEqual(['/api/b/main/loop/journal?before=8']);

    const t = new LoopStore('main', fetch);
    t.appendJournal([entry(8, 'bk-1'), entry(9)]);
    await t.ensure('bk-1');
    await t.ensure('bk-1');
    expect(urls.at(-1)).toBe('/api/b/main/loop/journal?issue=bk-1&before=8');
    expect(
      t
        .rows('bk-1')()
        .map((e) => e.id),
    ).toEqual([8, 4]);
  });

  it('the unfiltered view hides older entries only one issue brought in', async () => {
    const { fetch, urls } = pageFetch([{ events: [entry(3, 'bk-1')], next_before: 3 }]);
    const s = new LoopStore('main', fetch);
    s.appendJournal([entry(9, 'bk-1'), entry(10, 'bk-2')]);
    await s.loadMore('bk-1');
    expect(urls).toEqual(['/api/b/main/loop/journal?issue=bk-1&before=9']);
    expect(
      s
        .rows()()
        .map((e) => e.id),
    ).toEqual([10, 9]);
    expect(
      s
        .rows('bk-1')()
        .map((e) => e.id),
    ).toEqual([9, 3]);
  });

  it('entries paged in with More survive the next live entry without a gap', async () => {
    const older = Array.from({ length: 100 }, (_, i) => entry(100 - i));
    const { fetch, urls } = pageFetch([{ events: older, next_before: 1 }, { events: [] }]);
    const s = new LoopStore('main', fetch);
    s.appendJournal(Array.from({ length: JOURNAL_LIMIT }, (_, i) => entry(101 + i)));
    await s.loadMore();
    expect(s.journal.value).toHaveLength(JOURNAL_LIMIT + 100);
    s.appendJournal([entry(601)]);
    const ids = s
      .rows()()
      .map((e) => e.id);
    expect(ids).toHaveLength(JOURNAL_LIMIT + 100);
    expect(ids.at(0)).toBe(601);
    expect(ids.at(-1)).toBe(2);
    // Dicht: keine Lücke zwischen dem neuesten und dem ältesten gezeigten Eintrag.
    expect(ids.every((id, i) => i === 0 || ids[i - 1] === id + 1)).toBe(true);
    expect(s.hasMore().value).toBe(true);
    await s.loadMore();
    expect(urls.at(-1)).toBe('/api/b/main/loop/journal?before=2');
  });

  it('a trim moves every floor to the oldest kept entry and reopens More', async () => {
    const { fetch, urls } = pageFetch([{ events: [] }, { events: [] }]);
    const s = new LoopStore('main', fetch);
    s.appendJournal([entry(1, 'bk-1')]);
    await s.loadMore();
    await s.loadMore('bk-1');
    expect([s.hasMore().value, s.hasMore('bk-1').value]).toEqual([false, false]);
    s.appendJournal(Array.from({ length: JOURNAL_LIMIT }, (_, i) => entry(2 + i, 'bk-1')));
    expect(s.journal.value.at(-1)?.id).toBe(2);
    expect([s.hasMore().value, s.hasMore('bk-1').value]).toEqual([true, true]);
    urls.length = 0;
    s.loadMore('bk-1').catch(() => {});
    expect(urls).toEqual(['/api/b/main/loop/journal?issue=bk-1&before=2']);
  });

  it('resync with a gap starts the unfiltered view at the new page', async () => {
    const page = Array.from({ length: 10 }, (_, i) => entry(30 - i));
    const { fetch } = pageFetch([{ events: page, next_before: 21 }]);
    const s = new LoopStore('main', fetch);
    s.appendJournal([entry(4), entry(5)]);
    const generation = s.generation.value;
    await s.resync();
    expect(
      s
        .rows()()
        .map((e) => e.id),
    ).toEqual(page.map((e) => e.id));
    expect(s.generation.value).toBe(generation + 1);
    expect(s.hasMore().value).toBe(true);
  });

  it('resync treats a newest page below the known top as a restart', async () => {
    const newest = { events: [entry(3), entry(2)], next_before: 2 };
    const { fetch, urls } = pageFetch([newest, { ...newest }]);
    const s = new LoopStore('main', fetch);
    s.appendJournal([entry(41), entry(42)]);
    const generation = s.generation.value;
    await s.resync();
    expect(s.generation.value).toBe(generation + 1);
    expect(urls).toEqual(['/api/b/main/loop/journal', '/api/b/main/loop/journal']);
    expect(
      s
        .rows()()
        .map((e) => e.id),
    ).toEqual([3, 2]);
  });

  it('resync treats an empty newest page as a restart when entries are known', async () => {
    const { fetch } = pageFetch([{ events: [] }, { events: [] }]);
    const s = new LoopStore('main', fetch);
    s.appendJournal([entry(7)]);
    await s.resync();
    expect(s.journal.value).toEqual([]);
    expect(s.hasMore().value).toBe(false);
  });

  it('a first unfiltered page below entries an issue filter loaded is a restart', async () => {
    const { fetch } = pageFetch([
      { events: [entry(41, 'bk-1')] },
      { events: [entry(3)] },
      { events: [entry(3)] },
    ]);
    const s = new LoopStore('main', fetch);
    await s.ensure('bk-1');
    await s.ensure();
    await vi.waitFor(() => expect(s.journal.value.map((e) => e.id)).toEqual([3]));
  });

  it('a live entry arriving during resync is no restart', async () => {
    let release: (r: Response) => void = () => {};
    const fetch = vi.fn(() => new Promise<Response>((resolve) => (release = resolve)));
    const s = new LoopStore('main', fetch);
    s.appendJournal([entry(5), entry(4)]);
    const generation = s.generation.value;
    const run = s.resync();
    s.appendJournal([entry(6)]);
    release(new Response(JSON.stringify({ events: [entry(5), entry(4)] })));
    await run;
    expect(s.generation.value).toBe(generation);
    expect(s.journal.value.map((e) => e.id)).toEqual([6, 5, 4]);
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
      {
        issue: 'bk-1',
        round: 1,
        kind: 'conflict' as const,
        fingerprint: 'f1',
        merge_job: 4,
        created_at: 't1',
      },
      {
        issue: 'bk-1',
        round: 2,
        kind: 'verify_failed' as const,
        fingerprint: 'f2',
        created_at: 't2',
      },
    ];
    const next = state({ rounds, integrate_returns: { 'bk-1': 'build' } });
    s.apply(next);
    expect(s.toJson()).toEqual(next);
    s.dispose();
  });

  it('apply keeps shift and shifts; toJson carries them', () => {
    const s = new LoopStore();
    const shift = {
      id: 'u1',
      started_at: 't0',
      issues: [{ id: 'bk-1', seen_at: 't0', settled_at: 't1' }],
    };
    const shifts = [{ id: 'u1', started_at: 't0', issues: 1, orders: [3] }];
    const next = state({ shift, shifts });
    s.apply(next);
    expect(s.shift.value).toEqual(shift);
    expect(s.shifts.value).toEqual(shifts);
    expect(s.toJson()).toEqual(next);
    // Ohne Schicht fehlt das Feld wieder.
    s.apply(state());
    expect(s.shift.value).toBeUndefined();
    expect(s.toJson()).toEqual(state());
    expect(s.toJson()).not.toHaveProperty('shift');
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

describe('LoopStore.fetchShift', () => {
  it('asks GET /loop?shift=<id>, leaves the live state alone and gives undefined on 404', async () => {
    const urls: string[] = [];
    const chosen = state({
      shift: { id: 'u 1', started_at: 't0', ended_at: 't1', issues: [] },
      scope: ['other'],
    });
    const fetch = vi.fn(async (url: string) => {
      urls.push(url);
      return url.endsWith('shift=u%201')
        ? new Response(JSON.stringify(chosen))
        : new Response(JSON.stringify({ error: { code: 'not_found', message: 'no shift' } }), {
            status: 404,
          });
    });
    const s = new LoopStore('main', fetch);
    s.apply(state());
    expect(await s.fetchShift('u 1')).toEqual(chosen);
    expect(s.toJson()).toEqual(state());
    expect(await s.fetchShift('nope')).toBeUndefined();
    expect(urls).toEqual(['/api/b/main/loop?shift=u%201', '/api/b/main/loop?shift=nope']);
    s.dispose();
  });
});
