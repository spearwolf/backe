import { setLocale } from '../../i18n/locale.ts';
import { holdText } from '../../loop/backlog-texts.ts';
import type { Preview } from '../../loop/index.ts';
import type { CliIo } from '../io.ts';
import type { CommandEnv } from '../options.ts';
import { previewLines, setupAsk, startOutcomeJson, startUi, withAbort } from './loop.ts';

function fake(answers: string[]): { io: CliIo; questions: string[] } {
  const questions: string[] = [];
  const io = {
    argv: [],
    env: {},
    cwd: '/',
    stdout: () => {},
    stdoutBytes: () => {},
    stderr: () => {},
    readStdin: async () => '',
    isTTY: true,
    stdinIsTTY: true,
    runEditor: async () => 0,
    prompt: async (q: string) => {
      questions.push(q);
      return answers.shift() ?? '';
    },
  } satisfies CliIo;
  return { io, questions };
}

const detected = { verify: [], local_files: [] };

describe('setupAsk', () => {
  test('verify splits on semicolons, trims and drops empty parts; empty answer is none', async () => {
    const f = fake(['pnpm run lint; pnpm test ;', '']);
    const ask = setupAsk(f.io);
    expect(await ask.verify('app', detected)).toEqual(['pnpm run lint', 'pnpm test']);
    expect(f.questions[0]).toContain('app');
    expect(await ask.verify('app', detected)).toEqual([]);
  });

  test('harness and notify commands split on whitespace; empty notify is undefined', async () => {
    const ask = setupAsk(fake(['npx  claude-acp --x', 'notify-send  backe', '']).io);
    expect(await ask.harnessCommand()).toEqual(['npx', 'claude-acp', '--x']);
    expect(await ask.notifyCommand()).toEqual(['notify-send', 'backe']);
    expect(await ask.notifyCommand()).toBeUndefined();
  });

  test('confirm accepts y, yes, j and ja in any case, everything else is no', async () => {
    const ask = setupAsk(fake(['y', 'YES', 'j', 'Ja', 'n', '', 'maybe']).io);
    const got: boolean[] = [];
    for (let i = 0; i < 7; i++) got.push(await ask.confirm('ok?'));
    expect(got).toEqual([true, true, true, true, false, false, false]);
  });
});

const preview: Preview = {
  target: { kind: 'sprint', ref: 's1' },
  obstacles: 1,
  items: [
    {
      id: 'bck-a',
      title: 'A',
      state: 'todo',
      ready: true,
      workflow: 'task',
      workflow_source: 'config',
      repo: 'app',
      depends_on: [],
    },
    {
      id: 'bck-b',
      title: 'B',
      state: 'todo',
      ready: false,
      workflow: 'task',
      workflow_source: 'issue',
      depends_on: ['bck-a'],
      obstacle: { code: 'repo_missing', detail: {} },
    },
  ],
};

beforeEach(() => setLocale('en'));
afterEach(() => setLocale('de'));

test('previewLines shows target, one row per issue and the obstacle in plain English', () => {
  const out = previewLines(preview, holdText);
  expect(out[0]).toBe('sprint s1');
  expect(out[1]).toMatch(/^bck-a {2}todo {2}ready {2,}task \(config\) {2}app/);
  expect(out[2]).toContain('bck-b  todo  waiting  task (issue)');
  expect(out[2]).toContain('bck-a');
  expect(out[2]).toContain('The workflow needs a repository');
  expect(out.at(-1)).toBe('1 on hold');
});

test('startOutcomeJson renders snake_case keys', () => {
  const out = startOutcomeJson({ preview, created: true, handedTo: { host: 'h', pid: 7 } });
  expect(out).toMatchObject({ created: true, handed_to: { host: 'h', pid: 7 } });
  expect(out).not.toHaveProperty('handedTo');
});

describe('withAbort', () => {
  const counts = () => [process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')];

  test.each(['SIGINT', 'SIGTERM'] as const)(
    '%s aborts the signal; listeners are removed',
    async (sig) => {
      const before = counts();
      const aborted = await withAbort(async (signal) => {
        expect(signal.aborted).toBe(false);
        expect(counts()).toEqual([(before[0] ?? 0) + 1, (before[1] ?? 0) + 1]);
        const done = new Promise<boolean>((resolve) =>
          signal.addEventListener('abort', () => resolve(true)),
        );
        process.emit(sig);
        return done;
      });
      expect(aborted).toBe(true);
      expect(counts()).toEqual(before);
    },
  );

  test('listeners are removed after a normal return and after a throw', async () => {
    const before = counts();
    expect(await withAbort(async () => 'ok')).toBe('ok');
    expect(counts()).toEqual(before);
    await expect(
      withAbort(async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(counts()).toEqual(before);
  });
});

describe('startUi', () => {
  test.each([
    [true, true, true],
    [true, false, false],
    [false, true, false],
    [false, false, false],
  ])('stdinIsTTY %s and isTTY %s give tty %s', (stdinIsTTY, isTTY, tty) => {
    const { io } = fake([]);
    const env = { io: { ...io, stdinIsTTY, isTTY }, format: 'text' } as unknown as CommandEnv;
    expect(startUi(env, holdText).tty).toBe(tty);
  });
});
