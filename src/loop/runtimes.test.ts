import { catchErrAsync } from '../../test/helpers/catch.ts';
import { loopFixture } from '../../test/helpers/loop.ts';
import { BackeError } from '../core/errors.ts';
import { editIssue } from '../services/issues.ts';
import { syncNow } from '../services/sync.ts';
import type { SpawnSpec } from './runtime/types.ts';
import { acpDeps, loopRuntimes } from './runtimes.ts';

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

test('ask rejects with conflict until the engine takes questions, so the runtime declines', async () => {
  const { input: i } = await input();
  const refused = await catchErrAsync(() =>
    acpDeps(i).ask(spec('x'), { toolCallId: 't-1', questions: [], context: '' }),
  );
  expect((refused as BackeError).code).toBe('conflict');
  expect((refused as BackeError).message).toBe(
    'the loop does not take questions from sessions yet',
  );
});
