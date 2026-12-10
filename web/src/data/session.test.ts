import type { IssueJson, PatchJson } from '@backe/ui/api.ts';
import { describe, expect, it } from 'vitest';
import { hello, issue, patch, setup, state } from '../test/session-harness.ts';

describe('openSession', () => {
  it('the first hello loads the state', async () => {
    const { session, es, urls, answer } = setup();
    expect(urls).toEqual([]);
    es()?.emitOpen();
    es()?.emitEvent('hello', hello(1));
    expect(urls).toEqual(['/api/b/main/state']);
    expect(session.store.loaded.value).toBe(false);
    await answer(state(1));
    expect(session.store.loaded.value).toBe(true);
    expect(session.store.rev.value).toBe(1);
    expect(session.status.value).toBe('open');
    expect(session.error.value).toBeUndefined();
    session.dispose();
  });

  it('patches during the state load are applied after it', async () => {
    const { session, es, answer } = setup();
    es()?.emitEvent('hello', hello(1));
    es()?.emitEvent('patch', patch(2, [issue(2)]));
    es()?.emitEvent('patch', patch(3, [issue(3)]));
    expect(session.store.rev.value).toBe(0);
    await answer(state(1));
    expect(session.store.rev.value).toBe(3);
    expect(session.store.issues.keys.value).toHaveLength(3);
    session.dispose();
  });

  it('a patch not newer than the state is dropped', async () => {
    const { session, es, answer } = setup();
    es()?.emitEvent('hello', hello(2));
    es()?.emitEvent('patch', patch(2, [issue(2)]));
    es()?.emitEvent('patch', patch(3, [issue(3)]));
    await answer(state(2));
    expect(session.store.rev.value).toBe(3);
    expect(session.store.issues.keys.value).toEqual(['bk-t0001', 'bk-t0003']);
    session.dispose();
  });

  it('reset while loading loads once more', async () => {
    const { session, es, urls, answer } = setup();
    es()?.emitEvent('hello', hello(1));
    es()?.emitEvent('reset', {});
    es()?.emitEvent('reset', {});
    expect(urls).toHaveLength(1);
    await answer(state(1));
    expect(urls).toHaveLength(2);
    await answer(state(5));
    expect(urls).toHaveLength(2);
    expect(session.store.rev.value).toBe(5);
    session.dispose();
  });

  it('a gap in rev reloads the state', async () => {
    const { session, es, urls, answer } = setup();
    es()?.emitEvent('hello', hello(1));
    await answer(state(1));
    es()?.emitEvent('patch', patch(2, [issue(2)]));
    expect(session.store.rev.value).toBe(2);
    es()?.emitEvent('patch', patch(5));
    expect(urls).toHaveLength(2);
    es()?.emitEvent('patch', patch(6));
    await answer(state(6));
    expect(session.store.rev.value).toBe(6);
    expect(urls).toHaveLength(2);
    session.dispose();
  });

  it('a gap found while draining the buffer reloads and keeps the rest', async () => {
    const { session, es, urls, answer } = setup();
    es()?.emitEvent('hello', hello(1));
    es()?.emitEvent('patch', patch(4));
    es()?.emitEvent('patch', patch(5));
    await answer(state(1));
    expect(urls).toHaveLength(2);
    await answer(state(4));
    expect(session.store.rev.value).toBe(5);
    session.dispose();
  });

  it('a second hello does not reload', async () => {
    const { session, es, urls, answer } = setup();
    es()?.emitOpen();
    es()?.emitEvent('hello', hello(1));
    await answer(state(1));
    es()?.emitError();
    expect(session.status.value).toBe('offline');
    es()?.emitOpen();
    es()?.emitEvent('hello', hello(1));
    expect(urls).toHaveLength(1);
    session.dispose();
  });

  it('a hello during the load does not start a second one', async () => {
    const { session, es, urls, answer } = setup();
    es()?.emitEvent('hello', hello(1));
    es()?.emitEvent('hello', hello(1));
    expect(urls).toHaveLength(1);
    await answer(state(1));
    session.dispose();
  });

  it('sync events update the store', () => {
    const { session, es } = setup();
    es()?.emitEvent('sync', { ahead: 2 });
    expect(session.store.sync.value).toEqual({ ahead: 2 });
    session.dispose();
  });

  it('onApplied gets the patch and the server state before it', async () => {
    const { session, es, answer } = setup();
    es()?.emitEvent('hello', hello(1));
    await answer(state(1));
    const calls: Array<[PatchJson, ReadonlyMap<string, IssueJson | undefined>]> = [];
    session.onApplied((p, before) => calls.push([p, before]));
    session.store.setOverlay(1, new Map([['bk-t0001', { title: 'Lokal' }]]));
    es()?.emitEvent('patch', patch(2, [{ ...issue(1), title: 'Neu' }]));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[0].rev).toBe(2);
    expect(calls[0]?.[1].get('bk-t0001')?.title).toBe('Issue 1');
    es()?.emitEvent('patch', patch(2, [issue(1)]));
    expect(calls).toHaveLength(1);
    session.dispose();
  });

  it('a throwing listener neither breaks the patch nor other listeners; off unsubscribes', async () => {
    const { session, es, answer } = setup();
    es()?.emitEvent('hello', hello(1));
    await answer(state(1));
    const seen: number[] = [];
    session.onApplied(() => {
      throw new Error('boom');
    });
    const off = session.onApplied((p) => seen.push(p.rev));
    es()?.emitEvent('patch', patch(2, [issue(2)]));
    expect(session.store.rev.value).toBe(2);
    expect(seen).toEqual([2]);
    off();
    es()?.emitEvent('patch', patch(3, [issue(3)]));
    expect(seen).toEqual([2]);
    session.dispose();
  });

  it('patches drained after a load reach onApplied', async () => {
    const { session, es, answer } = setup();
    const seen: number[] = [];
    session.onApplied((p) => seen.push(p.rev));
    es()?.emitEvent('hello', hello(1));
    es()?.emitEvent('patch', patch(2, [issue(2)]));
    expect(seen).toEqual([]);
    await answer(state(1));
    expect(seen).toEqual([2]);
    session.dispose();
  });
});

describe('openSession loop events', () => {
  it('routes loop and loop_journal into the loop store and resyncs after a reconnect', () => {
    const { session, es, urls } = setup();
    es()?.emitEvent('hello', hello(1));
    es()?.emitEvent('loop', {
      instance: { running: true, host: null, pid: null, last_tick: null },
      paused: { all: false, repos: [] },
      orders: [],
      workflows: {},
      issue_workflows: {},
      limits: { review_rounds: 3, integrate_rounds: 2 },
      scope: [],
      slots: [],
      runs: [],
      merges: [],
      rounds: [],
      queues: [],
      attention: [],
    });
    expect(session.loop.present.value).toBe(true);
    es()?.emitEvent('loop_journal', { entries: [{ id: 1 }] });
    expect(session.loop.journal.value.map((e) => e.id)).toEqual([1]);
    urls.length = 0;
    es()?.emitEvent('hello', hello(1));
    expect(urls).toContain('/api/b/main/loop/journal');
    session.dispose();
  });

  it('passes restart of loop_journal on: the old entries go, the new journal loads', () => {
    const { session, es, urls } = setup();
    es()?.emitEvent('hello', hello(1));
    es()?.emitEvent('loop_journal', { entries: [{ id: 7, created_at: 'a' }] });
    urls.length = 0;
    es()?.emitEvent('loop_journal', { entries: [{ id: 1, created_at: 'b' }], restart: true });
    expect(session.loop.journal.value.map((e) => e.id)).toEqual([1]);
    expect(urls).toContain('/api/b/main/loop/journal?before=1');
    session.dispose();
  });
});
