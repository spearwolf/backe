import { catchErrAsync } from '../../test/helpers/catch.ts';
import { loopFixture } from '../../test/helpers/loop.ts';
import { BackeError } from '../core/errors.ts';
import { editIssue } from '../services/issues.ts';
import { syncNow } from '../services/sync.ts';
import { startEngine } from './engine.ts';
import { readJournal } from './journal.ts';
import type { SpawnSpec } from './runtime/types.ts';
import { acpDeps, engineRuntimes, type LoopRuntimesInput, loopRuntimes } from './runtimes.ts';

const spec = (issue: string, slot = 'bs-w1'): SpawnSpec => ({
  run: 'r1',
  issue,
  phase: 'build',
  slot,
  harness: 'claude-acp',
  prompt: '',
  cwd: '/',
  mode: 'worktree',
  addDirs: [],
  env: {},
  mcpServers: [],
  allow: [],
});

async function input(over: { harnesses?: object } = {}) {
  const f = await loopFixture();
  const cfg = { ...f.cfg, ...(over.harnesses === undefined ? {} : { harnesses: over.harnesses }) };
  return {
    f,
    input: {
      homes: f.b.homes,
      env: f.b.env,
      backlog: (await f.as('backstube')).backlog.value,
      cfg: cfg as typeof f.cfg,
      report: () => {},
      ask: async () => {},
    },
  };
}

test('no acp harness in the config means no runtime at all', async () => {
  const { input: i } = await input({ harnesses: {} });
  expect(loopRuntimes(i)).toEqual({});
});

test('an acp harness yields exactly the acp runtime, remote-control stays absent', async () => {
  const { input: i } = await input({
    harnesses: {
      a: { runtime: 'acp', command: ['x'], mode: 'default' },
      b: { runtime: 'remote-control', command: ['y'], mode: 'default' },
    },
  });
  expect(Object.keys(loopRuntimes(i))).toEqual(['acp']);
});

test('harness hands command, mode and session_meta of the config to the runtime', async () => {
  const { input: i } = await input({
    harnesses: {
      a: {
        runtime: 'acp',
        command: ['x', '--y'],
        mode: 'plan',
        session_meta: { k: 1 },
      },
    },
  });
  expect(acpDeps(i).harness('a')).toEqual({
    command: ['x', '--y'],
    mode: 'plan',
    sessionMeta: { k: 1 },
  });
});

test('an unknown harness is a validation error', async () => {
  const { input: i } = await input({ harnesses: {} });
  const e = await catchErrAsync(async () => acpDeps(i).harness('nope'));
  expect(e).toBeInstanceOf(BackeError);
  expect((e as BackeError).code).toBe('validation');
});

test('logs is the log directory of the loop paths', async () => {
  const { f, input: i } = await input();
  expect(acpDeps(i).logs).toBe(f.paths.logs);
});

test('phaseStatus reads backstube.status fresh from the working copy of the slot', async () => {
  const { f, input: i } = await input();
  const id = await f.issue({ title: 'Bake', state: 'todo' });
  const deps = acpDeps(i);
  const ctx = await f.as('bs-w1');
  await syncNow(ctx, { sleep: async () => {}, spawn: () => {} });
  expect(await deps.phaseStatus(spec(id))).toBeUndefined();
  await editIssue(ctx, id, { props: ['backstube.status=done'] });
  expect(await deps.phaseStatus(spec(id))).toBe('done');
});

test('phaseStatus rejects when the issue cannot be read, so the runtime can report it', async () => {
  const { input: i } = await input();
  const missing = await catchErrAsync(() => acpDeps(i).phaseStatus(spec('missing-id')));
  expect((missing as BackeError).code).toBe('not_found');
  await expect(acpDeps(i).phaseStatus(spec('x', 'no-such-role'))).rejects.toThrow();
});

test('the agent env is the env of the engine', async () => {
  const { input: i } = await input();
  expect(acpDeps(i).env).toBe(i.env);
});

test('ask hands the question to the engine sink', async () => {
  const { input: i } = await input();
  const asked: unknown[] = [];
  const form = { toolCallId: 't-1', questions: [], context: '' };
  await acpDeps({ ...i, ask: async (s, q) => void asked.push([s.run, q]) }).ask(spec('x'), form);
  expect(asked).toEqual([['r1', form]]);
});

test('engineRuntimes rejects questions until onEngine, then binds ask and report to the engine', async () => {
  const { f, input: i } = await input();
  let built: LoopRuntimesInput | undefined;
  const bound = engineRuntimes({ homes: f.b.homes, env: f.b.env, backlog: i.backlog }, (b) => {
    built = b;
    return {};
  });
  const factory = bound.runtimes;
  if (typeof factory !== 'function') throw new Error('engineRuntimes yields a factory');
  const form = { toolCallId: 't-1', questions: [], context: '' };

  factory(f.cfg);
  const early = await catchErrAsync(async () => built?.ask(spec('x'), form));
  expect(early.code).toBe('conflict');
  expect(early.message).toBe('the loop is not started yet');

  const engine = await startEngine({
    homes: f.b.homes,
    env: f.b.env,
    backlog: i.backlog,
    runtimes: factory,
    lock: { bootTime: 0 },
    sync: { sleep: async () => {}, spawn: () => {} },
    ...(bound.onEngine === undefined ? {} : { onEngine: bound.onEngine }),
  });
  try {
    built?.report({ run: 'r-x', kind: 'turn_end', status: 'failed', payload: null });
    const [event] = readJournal(engine.deps.db, { limit: 10 }).events;
    expect(event).toMatchObject({ rule: 'runtime', action: 'turn_end', status: 'failed' });
  } finally {
    await engine.stop();
  }
  // Gebunden an `engine.askQuestions`: Die gestoppte Engine lehnt mit ihrem eigenen Grund ab.
  const late = await catchErrAsync(async () => built?.ask(spec('x'), form));
  expect(late.message).toBe('the loop is stopping');
});
