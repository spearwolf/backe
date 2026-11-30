import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { testBacklog } from '../../../test/helpers/git.ts';
import { LoopConfigSchema } from '../../loop/config.ts';
import type { EngineInput } from '../../loop/index.ts';
import { loopPaths } from '../../loop/paths.ts';
import type { CliIo } from '../io.ts';
import { run } from '../run.ts';

/** Was die CLI an `startOrder`, `runService`, `startEngine` und `planOnce` übergeben hat. */
const seen = vi.hoisted(() => ({ calls: [] as { fn: string; input: Record<string, unknown> }[] }));

vi.mock('../../loop/index.ts', async (importActual) => {
  const actual = await importActual<typeof import('../../loop/index.ts')>();
  const spy =
    <F extends (input: never) => unknown>(fn: string, real: F) =>
    (input: Parameters<F>[0]) => {
      seen.calls.push({ fn, input: input as Record<string, unknown> });
      return real(input);
    };
  return {
    ...actual,
    startOrder: spy('startOrder', actual.startOrder),
    startEngine: spy('startEngine', actual.startEngine),
    planOnce: spy('planOnce', actual.planOnce),
    // `run` blockiert bis zum Signal; die Verdrahtung genügt.
    runService: spy('runService', async () => {}),
    tickOnce: (...args: Parameters<typeof actual.tickOnce>) => {
      seen.calls.push({
        fn: 'tickOnce',
        input: { signal: args[1]?.signal, onPass: args[1]?.onPass },
      });
      return actual.tickOnce(...args);
    },
  };
});

beforeEach(() => {
  seen.calls.length = 0;
});

async function setup(argv: string[]) {
  const b = await testBacklog();
  const paths = loopPaths(b.homes, (await b.context()).backlog.value);
  await mkdir(dirname(paths.config), { recursive: true });
  await writeFile(
    paths.config,
    JSON.stringify({
      human: b.handle,
      harness: 'fake',
      harnesses: { fake: { runtime: 'acp', command: ['fake'] } },
    }),
  );
  const io: CliIo = {
    argv,
    env: { ...b.env, BACKE_USER: b.handle },
    cwd: b.root,
    stdout: () => {},
    stdoutBytes: () => {},
    stderr: () => {},
    readStdin: async () => '',
    isTTY: false,
    stdinIsTTY: false,
    runEditor: async () => 0,
    prompt: async () => '',
  };
  return io;
}

const inputOf = (fn: string) =>
  seen.calls.find((c) => c.fn === fn)?.input as Partial<EngineInput> | undefined;

test.each([
  ['start', ['loop', 'start', '--dry-run', '--yes'], 'startOrder'],
  ['run', ['loop', 'run'], 'runService'],
  ['tick', ['loop', 'tick'], 'startEngine'],
])('loop %s hands the engine an acp runtime factory and the sink binding', async (_n, argv, fn) => {
  await run(await setup(argv));
  const input = inputOf(fn);
  // Eine Fabrik: Die Engine baut die Runtimes aus der Config, mit der sie startet.
  const factory = input?.runtimes;
  if (typeof factory !== 'function') throw new Error('runtimes is not a factory');
  const cfg = LoopConfigSchema.parse({
    human: 'spw',
    harnesses: { fake: { runtime: 'acp', command: ['fake'] } },
  });
  expect(Object.keys(factory(cfg))).toEqual(['acp']);
  expect(factory(LoopConfigSchema.parse({ human: 'spw' }))).toEqual({});
  expect(typeof input?.onEngine).toBe('function');
});

test('loop tick runs its pass through tickOnce with the abort signal and prints it on onPass', async () => {
  const io = await setup(['loop', 'tick', '--format', 'json']);
  const out: string[] = [];
  await run({ ...io, stdout: (s) => out.push(s) });
  expect(seen.calls.map((c) => c.fn)).toEqual(['startEngine', 'tickOnce']);
  expect(seen.calls[1]?.input.signal).toBeInstanceOf(AbortSignal);
  expect(typeof seen.calls[1]?.input.onPass).toBe('function');
  expect(JSON.parse(out.join(''))).toEqual({ actions: [] });
});

test('loop plan hands over no runtime', async () => {
  await run(await setup(['loop', 'plan']));
  expect(seen.calls.map((c) => c.fn)).toEqual(['planOnce']);
  expect(inputOf('planOnce')?.runtimes).toBeUndefined();
});
