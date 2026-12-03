import { I, snap } from '../../test/helpers/snapshot.ts';
import type { ResolvedContext } from '../context/resolve.ts';
import { BackeError, type ErrorCode } from '../core/errors.ts';
import { setLocale } from '../i18n/locale.ts';
import { openMemoryStateDb } from './db/open.ts';
import { kvGet, kvSet, listOrders, type OrderRow, setOrderState } from './db/tables.ts';
import { m } from './orders.messages.ts';
import {
  ignoredOptions,
  type OrderArgs,
  type OrderTarget,
  placeOrder,
  resolveOrderTarget,
  withdrawOrder,
} from './orders.ts';

const ctxWith = (sprint?: string) => ({ sprint: { value: sprint } }) as unknown as ResolvedContext;

const s = snap({
  sprints: ['w47', I(2), 't00'],
  projects: ['a/b'],
  issues: [{ id: I(1) }, { id: I(2) }],
});

function failure(fn: () => unknown): BackeError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(BackeError);
    return err as BackeError;
  }
  throw new Error('no error thrown');
}

describe('resolveOrderTarget', () => {
  it.each<[string, string | undefined, OrderArgs, OrderTarget]>([
    ['sprint slug', undefined, { ref: 'w47' }, { kind: 'sprint', ref: 'w47' }],
    ['issue id', undefined, { ref: I(1) }, { kind: 'issue', ref: I(1) }],
    ['project path', undefined, { project: 'a/b' }, { kind: 'project', ref: 'a/b' }],
    ['context sprint without argument', 'w47', {}, { kind: 'sprint', ref: 'w47' }],
    [
      'explicit target default',
      undefined,
      { ref: 'w47', target: 'default' },
      { kind: 'sprint', ref: 'w47' },
    ],
    ['--sprint for an ambiguous name', undefined, { sprint: I(2) }, { kind: 'sprint', ref: I(2) }],
    ['--issue for an ambiguous name', undefined, { issue: I(2) }, { kind: 'issue', ref: I(2) }],
    ['argument beats the context sprint', 'w47', { ref: I(1) }, { kind: 'issue', ref: I(1) }],
    // backe.md §2.5: ein eindeutiger Anfang genügt, ohne Groß-/Kleinschreibung.
    ['a short issue prefix', undefined, { ref: 't0001' }, { kind: 'issue', ref: I(1) }],
    ['an upper-case issue id', undefined, { ref: 'BK-T0001' }, { kind: 'issue', ref: I(1) }],
    ['--issue with a short form', undefined, { issue: 'T0001' }, { kind: 'issue', ref: I(1) }],
  ])('resolves %s', (_name, ctxSprint, args, expected) => {
    expect(resolveOrderTarget(ctxWith(ctxSprint), s, args)).toEqual(expected);
  });

  it.each<[string, string | undefined, OrderArgs, ErrorCode, RegExp | (() => string)]>([
    ['no argument and no context sprint', undefined, {}, 'usage', () => m.noTarget],
    ['an empty context sprint', '', {}, 'usage', () => m.noTarget],
    ['a name that is sprint and issue', undefined, { ref: I(2) }, 'ambiguous', /--issue/],
    ['a name that matches nothing', undefined, { ref: 'nope' }, 'not_found', /nope/],
    ['an unknown --sprint', undefined, { sprint: 'nope' }, 'not_found', /nope/],
    ['an unknown --issue', undefined, { issue: 'bk-zzzzz' }, 'not_found', /bk-zzzzz/],
    ['an ambiguous issue prefix', undefined, { ref: 't000' }, 'ambiguous', /bk-t0001/],
    ['an ambiguous --issue prefix', undefined, { issue: 't000' }, 'ambiguous', /bk-t0002/],
    ['a sprint that is also an issue prefix', undefined, { ref: 't00' }, 'ambiguous', /--issue/],
    [
      'a name too short for an issue that matches nothing',
      undefined,
      { ref: 'ab' },
      'not_found',
      /ab/,
    ],
    ['an unknown project', undefined, { project: 'x/y' }, 'not_found', /x\/y/],
    [
      'ref and project together',
      undefined,
      { ref: 'w47', project: 'a/b' },
      'usage',
      () => m.twoTargets('ref', 'project'),
    ],
    [
      '--sprint and --issue together',
      undefined,
      { sprint: 'w47', issue: I(1) },
      'usage',
      () => m.twoTargets('sprint', 'issue'),
    ],
    ['--target sprint', undefined, { ref: 'w47', target: 'sprint' }, 'usage', () => m.targetSprint],
  ])('rejects %s', (_name, ctxSprint, args, code, text) => {
    const err = failure(() => resolveOrderTarget(ctxWith(ctxSprint), s, args));
    expect(err.code).toBe(code);
    if (typeof text === 'function') expect(err.message).toBe(text());
    else expect(`${err.message} ${err.hint ?? ''}`).toMatch(text);
  });

  it('names the hint in English when the locale is en', () => {
    setLocale('en');
    try {
      const err = failure(() => resolveOrderTarget(ctxWith(), s, {}));
      expect(err.hint).toContain('--sprint');
      expect(err.message).toBe('No target given and no sprint in the context');
    } finally {
      setLocale('de');
    }
  });
});

describe('ignoredOptions', () => {
  const live = (over: Partial<OrderRow> = {}): OrderRow => ({
    id: 1,
    kind: 'sprint',
    ref: 'w47',
    level: null,
    workflow: null,
    target: null,
    close: 1,
    state: 'active',
    created_at: '2026-11-29T10:00:00.000Z',
    ended_at: null,
    ...over,
  });

  it('names every given option the live order does not carry, in a fixed order', () => {
    expect(
      ignoredOptions(live(), { close: false, target: 'sprint', workflow: 'task', level: 'top' }),
    ).toEqual(['level', 'workflow', 'target', 'close']);
  });

  it('options left out and options equal to the order are not ignored', () => {
    expect(ignoredOptions(live({ workflow: 'task', close: 0 }), {})).toEqual([]);
    const order = live({ level: 'top', workflow: 'task', target: 'default', close: 0 });
    expect(
      ignoredOptions(order, { level: 'top', workflow: 'task', target: 'default', close: false }),
    ).toEqual([]);
  });

  it('an order without level or target counts as leaf and default', () => {
    expect(ignoredOptions(live(), { level: 'leaf', target: 'default' })).toEqual([]);
    expect(ignoredOptions(live({ level: 'top' }), { level: 'leaf' })).toEqual(['level']);
  });
});

describe('placeOrder and withdrawOrder', () => {
  const target: OrderTarget = { kind: 'sprint', ref: 'w47' };
  const now = new Date('2026-11-29T10:00:00Z');

  it('creates an order carrying the args, close 0 for no-close', () => {
    const db = openMemoryStateDb();
    const { order, created } = placeOrder(
      db,
      target,
      { level: 'top', workflow: 'direct', target: 'default', close: false },
      now,
    );
    expect(created).toBe(true);
    expect(order).toMatchObject({
      kind: 'sprint',
      ref: 'w47',
      level: 'top',
      workflow: 'direct',
      target: 'default',
      close: 0,
      state: 'active',
      created_at: now.toISOString(),
      ended_at: null,
    });
    expect(listOrders(db)).toEqual([order]);
  });

  it('leaves the optional columns empty and closes by default', () => {
    const { order } = placeOrder(openMemoryStateDb(), target, {});
    expect(order).toMatchObject({ level: null, workflow: null, target: null, close: 1 });
  });

  it.each(['active', 'stuck'] as const)(
    'returns the existing order for a target whose order is %s',
    (state) => {
      const db = openMemoryStateDb();
      const first = placeOrder(db, target, { workflow: 'a' }).order;
      setOrderState(db, first.id, state);
      const again = placeOrder(db, target, { workflow: 'b' });
      expect(again.created).toBe(false);
      expect(again.order.id).toBe(first.id);
      expect(again.order.workflow).toBe('a');
      expect(listOrders(db)).toHaveLength(1);
    },
  );

  it.each(['stopped', 'done'] as const)('creates a new order after the old one is %s', (state) => {
    const db = openMemoryStateDb();
    const first = placeOrder(db, target, {}).order;
    setOrderState(db, first.id, state, now.toISOString());
    const again = placeOrder(db, target, {});
    expect(again.created).toBe(true);
    expect(again.order.id).not.toBe(first.id);
  });

  it('a stop with the short form of an issue hits the order placed with its full id', () => {
    const db = openMemoryStateDb();
    const placed = placeOrder(db, resolveOrderTarget(ctxWith(), s, { ref: I(1) }), {}).order;
    const stopped = withdrawOrder(db, resolveOrderTarget(ctxWith(), s, { ref: 'T0001' }), now);
    expect(stopped).toMatchObject({ id: placed.id, kind: 'issue', ref: I(1), state: 'stopped' });
  });

  it('treats the same ref of another kind as another target', () => {
    const db = openMemoryStateDb();
    placeOrder(db, { kind: 'sprint', ref: I(2) }, {});
    expect(placeOrder(db, { kind: 'issue', ref: I(2) }, {}).created).toBe(true);
  });

  it.each(['active', 'stuck'] as const)('withdraws a %s order and stamps ended_at', (state) => {
    const db = openMemoryStateDb();
    const { order } = placeOrder(db, target, {});
    setOrderState(db, order.id, state);
    const stopped = withdrawOrder(db, target, now);
    expect(stopped).toMatchObject({ id: order.id, state: 'stopped', ended_at: now.toISOString() });
    expect(listOrders(db)).toEqual([stopped]);
  });

  it('withdrawing forgets the announced stuck set', () => {
    const db = openMemoryStateDb();
    const { order } = placeOrder(db, target, {});
    kvSet(db, `stuck_seen:${order.id}`, 'h');
    withdrawOrder(db, target, now);
    expect(kvGet(db, `stuck_seen:${order.id}`)).toBeUndefined();
  });

  it.each(['empty table', 'only a finished order'])('rejects withdrawing with %s', (setup) => {
    const db = openMemoryStateDb();
    if (setup !== 'empty table') {
      const { order } = placeOrder(db, target, {});
      setOrderState(db, order.id, 'done', now.toISOString());
    }
    expect(failure(() => withdrawOrder(db, target)).code).toBe('not_found');
  });
});
