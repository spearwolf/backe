import type { SpawnSpec } from '../../src/loop/runtime/types.ts';
import { createIssue } from '../../src/services/issues.ts';
import { type LoopFixture, loopFixture } from './loop.ts';
import type { FakeStep } from './loop-runtime.ts';

const spec = (slot = 'bs-w1'): SpawnSpec => ({
  run: 'r1',
  issue: 'bk-1',
  phase: 'build',
  slot,
  harness: 'fake',
  prompt: 'p',
  cwd: '/x',
  mode: 'worktree',
  addDirs: [],
  env: {},
  mcpServers: [],
  allow: [],
});

let step: FakeStep;
let fx: LoopFixture;
beforeEach(async () => {
  fx = await loopFixture({ script: () => step });
});

test('finish schreibt als Slot, meldet onExit und der Handle ist danach tot', async () => {
  let writer: string | undefined;
  step = {
    kind: 'finish',
    write: async (ctx) => {
      writer = ctx.user.value;
      await createIssue(ctx, { title: 'vom Slot' });
    },
  };
  const exits: string[] = [];
  fx.runtime.onExit((h) => exits.push(h));
  const handle = await fx.runtime.spawn(spec());
  expect(handle).toBe('fake-1');
  await fx.runtime.settle();
  expect(writer).toBe('bs-w1');
  expect(exits).toEqual(['fake-1']);
  expect(await fx.runtime.alive(handle)).toBe(false);
  expect(fx.runtime.spawned).toHaveLength(1);
});

test('crash stirbt ohne Write und meldet onExit', async () => {
  step = { kind: 'crash' };
  const exits: string[] = [];
  fx.runtime.onExit((h) => exits.push(h));
  const handle = await fx.runtime.spawn(spec());
  expect(exits).toEqual([]);
  expect(await fx.runtime.alive(handle)).toBe(true);
  await fx.runtime.settle();
  expect(exits).toEqual([handle]);
  expect(await fx.runtime.alive(handle)).toBe(false);
});

test('settle stellt einen crash auch unter Fake Timers zu', async () => {
  vi.useFakeTimers();
  try {
    step = { kind: 'crash' };
    const exits: string[] = [];
    fx.runtime.onExit((h) => exits.push(h));
    const handle = await fx.runtime.spawn(spec());
    await fx.runtime.settle();
    expect(exits).toEqual([handle]);
  } finally {
    vi.useRealTimers();
  }
});

test('hang lebt bis kill; kill ist idempotent, link leer, list zeigt Lebende', async () => {
  step = { kind: 'hang' };
  const off = fx.runtime.onExit(() => {});
  off();
  const handle = await fx.runtime.spawn(spec());
  expect(await fx.runtime.alive(handle)).toBe(true);
  expect(await fx.runtime.list()).toEqual([handle]);
  expect(fx.runtime.link(handle)).toBeUndefined();
  await fx.runtime.kill(handle);
  await fx.runtime.kill(handle);
  await fx.runtime.kill('unbekannt');
  expect(fx.runtime.killed).toEqual([handle]);
  expect(await fx.runtime.alive(handle)).toBe(false);
  expect(await fx.runtime.list()).toEqual([]);
});

test.each(['kill', 'finish', 'park'] as const)(
  'ein fragender Handle fragt nach %s nicht mehr',
  async (end) => {
    step = end === 'finish' ? { kind: 'finish', write: async () => {} } : { kind: 'hang' };
    const exits: string[] = [];
    fx.runtime.onExit((h) => exits.push(h));
    const handle = await fx.runtime.spawn(spec());
    fx.runtime.asked.add(handle);
    expect(fx.runtime.asking(handle)).toBe(true);
    if (end === 'finish') await fx.runtime.settle();
    else await fx.runtime[end](handle);
    expect(fx.runtime.asking(handle)).toBe(false);
    expect(exits).toEqual([handle]);
    expect(await fx.runtime.alive(handle)).toBe(false);
  },
);

test('park merkt sich den Handle, beendet ihn einmal und ist idempotent', async () => {
  step = { kind: 'hang' };
  const handle = await fx.runtime.spawn(spec());
  await fx.runtime.park(handle);
  await fx.runtime.park(handle);
  await fx.runtime.park('unbekannt');
  expect(fx.runtime.parked).toEqual([handle]);
  expect(fx.runtime.killed).toEqual([]);
});

test('ein werfender finish-Write tötet den Handle und landet in errors', async () => {
  const boom = new Error('boom');
  step = {
    kind: 'finish',
    write: async () => {
      throw boom;
    },
  };
  const handle = await fx.runtime.spawn(spec());
  await fx.runtime.settle();
  expect(fx.runtime.errors).toEqual([boom]);
  expect(await fx.runtime.alive(handle)).toBe(false);
});

test('Fixture: Rollen, Config, Order und Issue', async () => {
  const id = await fx.issue({ title: 'Test' });
  expect(id).toMatch(/^bk-/);
  expect(fx.order('issue', id)).toBe(1);
  expect(fx.cfg.human).toBe('spw');
  expect(fx.cfg.harnesses.fake?.command).toEqual(['fake']);
  expect((await fx.as('bs-review')).user.value).toBe('bs-review');
  expect(await fx.as('bs-review')).toBe(await fx.as('bs-review'));
});
