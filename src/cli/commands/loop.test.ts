import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { PassThrough } from 'node:stream';
import { catchErrAsync } from '../../../test/helpers/catch.ts';
import { revParse, testBacklog } from '../../../test/helpers/git.ts';
import { setLocale } from '../../i18n/locale.ts';
import { holdText } from '../../loop/backlog-texts.ts';
import type { Preview, PreviewItem } from '../../loop/index.ts';
import { loopPaths } from '../../loop/paths.ts';
import { previewHold } from '../../loop/workflows.messages.ts';
import { createIssue } from '../../services/issues.ts';
import { createSprint } from '../../services/sprints.ts';
import { type CliIo, isCliAbort, type PromptOptions, promptAborted, promptOn } from '../io.ts';
import type { CommandEnv } from '../options.ts';
import { run } from '../run.ts';
import { m } from './loop.messages.ts';
import {
  attentionColumns,
  commandWords,
  outcomeText,
  previewLines,
  setupAsk,
  startOutcomeJson,
  startUi,
  withAbort,
} from './loop.ts';

function fake(answers: string[]): {
  io: CliIo;
  questions: string[];
  strict: boolean[];
  signals: (AbortSignal | undefined)[];
} {
  const questions: string[] = [];
  const strict: boolean[] = [];
  const signals: (AbortSignal | undefined)[] = [];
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
    prompt: async (q: string, opts?: PromptOptions) => {
      questions.push(q);
      strict.push(opts?.abortOnEnd === true);
      signals.push(opts?.signal);
      const answer = answers.shift();
      if (answer !== undefined) return answer;
      // Wie `promptOn`: Am Ende der Eingabe bricht eine Frage mit `abortOnEnd` ab.
      if (opts?.abortOnEnd === true) throw promptAborted();
      return '';
    },
  } satisfies CliIo;
  return { io, questions, strict, signals };
}

const detected = { verify: [], local_files: [] };

describe('commandWords', () => {
  test.each([
    ['plain words split on any whitespace', 'npx  claude-acp\t--x', ['npx', 'claude-acp', '--x']],
    ['single and double quotes group', `a 'b c' "d e"`, ['a', 'b c', 'd e']],
    ['one quote kind is literal inside the other', `"it's" 'say "hi"'`, ["it's", 'say "hi"']],
    ['quoted parts join the word they touch', `--x="a b"c`, ['--x=a bc']],
    ['empty quotes are an empty argument', `a '' ""`, ['a', '', '']],
    ['an empty answer is no words', '   ', []],
  ])('%s', (_name, answer, words) => {
    expect(commandWords(answer)).toEqual(words);
  });

  test.each([`a "b`, `'`, `a 'b" c`])('an unclosed quote in %s is undefined', (answer) => {
    expect(commandWords(answer)).toBeUndefined();
  });
});

describe('setupAsk', () => {
  test('verify splits on semicolons, trims and drops empty parts; empty answer is none', async () => {
    const f = fake(['pnpm run lint; pnpm test ;', '']);
    const ask = setupAsk(f.io);
    expect(await ask.verify('app', detected)).toEqual(['pnpm run lint', 'pnpm test']);
    expect(f.questions[0]).toContain('app');
    expect(await ask.verify('app', detected)).toEqual([]);
  });

  test('harness and notify commands keep quoted arguments together', async () => {
    const ask = setupAsk(
      fake([`"/opt/my tools/acp" --name 'a b'`, `notify-send "Backstube ok"`]).io,
    );
    expect(await ask.harnessCommand()).toEqual(['/opt/my tools/acp', '--name', 'a b']);
    expect(await ask.notifyCommand()).toEqual(['notify-send', 'Backstube ok']);
  });

  test('an unclosed quote in a command is validation, not a guessed command', async () => {
    const err = await catchErrAsync(() => setupAsk(fake([`acp "--x`]).io).harnessCommand());
    expect(err).toMatchObject({ code: 'validation', message: 'Unclosed quote in: acp "--x' });
  });

  test('the command questions say how to quote', () => {
    expect(m.askHarness).toContain('quote');
    expect(m.askNotify).toContain('quote');
  });

  test('harness and notify commands split on whitespace; empty notify is undefined', async () => {
    const ask = setupAsk(fake(['npx  claude-acp --x', 'notify-send  backe', '']).io);
    expect(await ask.harnessCommand()).toEqual(['npx', 'claude-acp', '--x']);
    expect(await ask.notifyCommand()).toEqual(['notify-send', 'backe']);
    expect(await ask.notifyCommand()).toBeUndefined();
  });

  test('every question aborts at the end of input instead of taking it as an empty answer', async () => {
    const f = fake([]);
    const ask = setupAsk(f.io);
    const abort = { name: 'AbortError' };
    await expect(ask.verify('app', detected)).rejects.toMatchObject(abort);
    await expect(ask.harnessCommand()).rejects.toMatchObject(abort);
    await expect(ask.notifyCommand()).rejects.toMatchObject(abort);
    await expect(ask.confirm('ok?')).rejects.toMatchObject(abort);
    expect(f.strict).toEqual([true, true, true, true]);
  });

  test('every question gets the signal of the command', async () => {
    const f = fake(['', 'acp', '', 'n']);
    const { signal } = new AbortController();
    const ask = setupAsk(f.io, signal);
    await ask.verify('app', detected);
    await ask.harnessCommand();
    await ask.notifyCommand();
    await ask.confirm('ok?');
    expect(f.signals).toEqual([signal, signal, signal, signal]);
  });

  test('Ctrl-C at a question without a terminal ends it, though withAbort holds SIGINT', async () => {
    // Ohne Rohmodus kommt Ctrl-C als `SIGINT`; den fängt `withAbort`, nicht readline.
    const input = new PassThrough();
    const io = { ...fake([]).io, prompt: promptOn(input, new PassThrough()) };
    const error = await withAbort(async (signal) => {
      const asked = setupAsk(io, signal).harnessCommand();
      process.emit('SIGINT');
      return asked.catch((e: unknown) => e);
    });
    expect(error).toMatchObject({ name: 'AbortError' });
    expect(isCliAbort(error)).toBe(true);
  });

  test('confirm accepts y, yes, j and ja in any case, everything else is no', async () => {
    const ask = setupAsk(fake(['y', 'YES', 'j', 'Ja', 'n', '', 'maybe']).io);
    const got: boolean[] = [];
    for (let i = 0; i < 7; i++) got.push(await ask.confirm('ok?'));
    expect(got).toEqual([true, true, true, true, false, false, false]);
  });
});

test('an AbortError from neither the prompt nor the command signal is an error, not Ctrl-C', async () => {
  const b = await testBacklog();
  let stderr = '';
  const io: CliIo = {
    ...fake([]).io,
    argv: ['loop', 'init'],
    env: { ...b.env, BACKE_USER: 'spw' },
    cwd: b.root,
    stderr: (s) => {
      stderr += s;
    },
    prompt: async () => {
      throw new DOMException('fetch aborted', 'AbortError');
    },
  };

  // Kein `BackeError`: Exit-Code 1 wie jeder unerwartete Fehler (`backe.md §2.18`).
  expect(await run(io)).toBe(1);

  expect(stderr).toContain('fetch aborted');
});

test('an abort at a setup question ends backe loop init with 130, without an error and without a write', async () => {
  const b = await testBacklog();
  const head = await revParse(b.root, 'HEAD');
  let stderr = '';
  const io: CliIo = {
    ...fake([]).io,
    argv: ['loop', 'init'],
    env: { ...b.env, BACKE_USER: 'spw' },
    cwd: b.root,
    stderr: (s) => {
      stderr += s;
    },
  };

  expect(await run(io)).toBe(130);

  expect(stderr.trim()).toBe('');
  expect(await revParse(b.root, 'HEAD')).toBe(head);
});

/**
 * Ein Backlog mit `config.jsonc` und Sprint `s1`, dessen Issue einen unbekannten Workflow hat: Die
 * Vorschau von `start` zeigt ein Hindernis. Dazu eine Fake-Ein- und Ausgabe mit Terminal.
 */
async function withObstacle(argv: string[], answers: string[]) {
  const b = await testBacklog();
  const ctx = await b.context();
  await createSprint(ctx, { slug: 's1' });
  await createIssue(ctx, {
    title: 'Bake',
    state: 'todo',
    sprints: ['s1'],
    props: ['backstube.workflow=nope'],
  });
  const paths = loopPaths(b.homes, ctx.backlog.value);
  await mkdir(dirname(paths.config), { recursive: true });
  await writeFile(
    paths.config,
    JSON.stringify({
      human: b.handle,
      harness: 'fake',
      harnesses: { fake: { runtime: 'acp', command: ['fake'] } },
    }),
  );
  const out = { stdout: '', stderr: '' };
  const f = fake(answers);
  const io: CliIo = {
    ...f.io,
    argv,
    env: { ...b.env, BACKE_USER: b.handle },
    cwd: b.root,
    stdout: (x) => {
      out.stdout += x;
    },
    stderr: (x) => {
      out.stderr += x;
    },
  };
  return { io, out, questions: f.questions, paths };
}

test('a declined order at the obstacle question places nothing and exits with 0', async () => {
  const { io, out, questions, paths } = await withObstacle(['loop', 'start', 's1'], ['n']);

  expect(await run(io)).toBe(0);

  expect(questions).toEqual(['Issues that would go on hold: 1. Place the order anyway? [y/N] ']);
  expect(out.stdout.trimEnd().split('\n').at(-1)).toBe(m.orderDeclined);
  expect(existsSync(paths.stateDb)).toBe(false);
});

test('--format json never asks: obstacles without -y are usage with a hint on -y', async () => {
  const { io, out, questions, paths } = await withObstacle(
    ['loop', 'start', 's1', '--format', 'json'],
    [],
  );

  expect(await run(io)).toBe(2);

  expect(questions).toEqual([]);
  expect(JSON.parse(out.stderr).error).toMatchObject({
    code: 'usage',
    hint: expect.stringContaining('-y'),
  });
  expect(out.stdout).toBe('');
  expect(existsSync(paths.stateDb)).toBe(false);
});

const preview: Preview = {
  target: { kind: 'sprint', ref: 's1' },
  obstacles: 1,
  paused: { all: false, repos: [] },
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
  expect(out.join('\n')).not.toContain('Dispatch paused');
});

test('previewLines speaks German with a German locale, obstacles included', () => {
  setLocale('de');
  const out = previewLines(preview, previewHold);
  expect(out[2]).toContain('Der Workflow braucht ein Repository');
  expect(out.at(-1)).toBe('1 zurückgestellt');
});

test('previewLines names why the claim leaves an issue out and shows the emergency brake', () => {
  const base = preview.items[0] as PreviewItem;
  const out = previewLines(
    {
      target: { kind: 'sprint', ref: 's1' },
      obstacles: 0,
      paused: { all: true, repos: ['api'] },
      items: [
        { ...base, id: 'bck-c', ready: false, not_ready: { code: 'phase_close', detail: {} } },
        {
          ...base,
          id: 'bck-d',
          ready: false,
          not_ready: { code: 'repo_paused', detail: { repo: 'api' } },
        },
      ],
    },
    holdText,
  );
  expect(out[1]).toContain('bck-c  todo  closing');
  expect(out[2]).toContain('bck-d  todo  paused (api)');
  expect(out.at(-1)).toBe('Dispatch paused: all, api');
});

describe('outcomeText', () => {
  const order = {
    id: 1,
    kind: 'sprint',
    ref: 's1',
    level: null,
    workflow: 'task',
    target: null,
    close: 1,
    state: 'active',
    created_at: '2026-11-29T10:00:00.000Z',
    ended_at: null,
  } as const;

  test('a live order names the ignored options as flags before the hand-over', () => {
    const out = outcomeText(
      {
        preview,
        order,
        created: false,
        ignored: ['level', 'workflow', 'target', 'close'],
        handedTo: { host: 'h', pid: 7 },
      },
      false,
    );
    expect(out).toEqual([
      'Order already running: sprint s1',
      'The running order keeps its own options; ignored: --level, --workflow, --target, --no-close',
      'Handed to the running instance (h:7)',
    ]);
  });

  test('a dry run shows only the ignored options, and nothing without them', () => {
    expect(outcomeText({ preview, ignored: ['workflow'] }, true)).toEqual([
      'The running order keeps its own options; ignored: --workflow',
    ]);
    expect(outcomeText({ preview }, true)).toEqual([]);
  });

  test('the notice is German under de', () => {
    setLocale('de');
    expect(outcomeText({ preview, ignored: ['close'] }, true)).toEqual([
      'Der laufende Auftrag behält seine Optionen; ignoriert: --no-close',
    ]);
  });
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

  test('showReport prints the report in text mode and stays silent with --format json', () => {
    const { io } = fake([]);
    const report = {
      order: 1,
      kind: 'sprint' as const,
      ref: 's1',
      repos: [],
      without_commit: [],
      dropped: [],
      questions: 0,
      predecided: 0,
      duration_s: 60,
      sprint_closed: true,
    };
    const text = { io, format: 'text', out: vi.fn() } as unknown as CommandEnv;
    startUi(text, holdText).showReport(report, 'Sprint s1 is done after 1 min.');
    expect(text.out).toHaveBeenCalledWith(expect.stringContaining('Sprint s1'));
    const json = { io, format: 'json', out: vi.fn() } as unknown as CommandEnv;
    startUi(json, holdText).showReport(report, 'Sprint s1 is done after 1 min.');
    expect(json.out).not.toHaveBeenCalled();
  });

  test('--format json never asks, even in a terminal', () => {
    const { io } = fake([]);
    const env = { io, format: 'json' } as unknown as CommandEnv;
    expect(startUi(env, holdText).tty).toBe(false);
  });
});

describe('attention lines of loop status', () => {
  afterEach(() => setLocale('de'));

  test('name the decision or the rejected requests instead of the English data text', () => {
    setLocale('de');
    expect(
      [
        { issue: 'ab-1', kind: 'escalated', reason: 'Waiting for…', decision: 'ab-9' },
        { issue: 'ab-2', kind: 'allowlist', reason: 'Rejected…', commands: ['npm test', 'fetch'] },
        { issue: 'ab-3', kind: 'on_hold', reason: 'On hold' },
      ].map((a) => attentionColumns(a as never)),
    ).toEqual([
      ['ab-1', 'eskaliert', 'ab-9'],
      ['ab-2', 'Allowlist', 'npm test, fetch'],
      ['ab-3', 'zurückgestellt', ''],
    ]);
  });
});
