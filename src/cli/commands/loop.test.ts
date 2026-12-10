import { PassThrough } from 'node:stream';
import { catchErrAsync } from '../../../test/helpers/catch.ts';
import { revParse, testBacklog } from '../../../test/helpers/git.ts';
import { setLocale } from '../../i18n/locale.ts';
import { holdText } from '../../loop/backlog-texts.ts';
import type { Preview, PreviewItem, StartOutcome } from '../../loop/index.ts';
import { previewHold } from '../../loop/workflows.messages.ts';
import { type CliIo, isCliAbort, type PromptOptions, promptAborted, promptOn } from '../io.ts';
import type { CommandEnv } from '../options.ts';
import { run } from '../run.ts';
import { m } from './loop.messages.ts';
import {
  attentionColumns,
  commandWords,
  harnessPauseLines,
  outcomeText,
  pausedReasonLines,
  previewLines,
  runColumns,
  setupAsk,
  shiftLines,
  startOutcomeJson,
  startUi,
  triagedColumns,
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

  test('the harness command keeps quoted arguments together', async () => {
    const ask = setupAsk(fake([`"/opt/my tools/acp" --name 'a b'`]).io);
    expect(await ask.harnessCommand()).toEqual(['/opt/my tools/acp', '--name', 'a b']);
  });

  test('an unclosed quote in a command is validation, not a guessed command', async () => {
    const err = await catchErrAsync(() => setupAsk(fake([`acp "--x`]).io).harnessCommand());
    expect(err).toMatchObject({ code: 'validation', message: 'Unclosed quote in: acp "--x' });
  });

  test('the command question says how to quote', () => {
    expect(m.askHarness).toContain('quote');
  });

  test('the harness command splits on whitespace', async () => {
    const ask = setupAsk(fake(['npx  claude-acp --x']).io);
    expect(await ask.harnessCommand()).toEqual(['npx', 'claude-acp', '--x']);
  });

  test('every question aborts at the end of input instead of taking it as an empty answer', async () => {
    const f = fake([]);
    const ask = setupAsk(f.io);
    const abort = { name: 'AbortError' };
    await expect(ask.verify('app', detected)).rejects.toMatchObject(abort);
    await expect(ask.harnessCommand()).rejects.toMatchObject(abort);
    await expect(ask.confirm('ok?')).rejects.toMatchObject(abort);
    expect(f.strict).toEqual([true, true, true]);
  });

  test('every question gets the signal of the command', async () => {
    const f = fake(['', 'acp', 'n']);
    const { signal } = new AbortController();
    const ask = setupAsk(f.io, signal);
    await ask.verify('app', detected);
    await ask.harnessCommand();
    await ask.confirm('ok?');
    expect(f.signals).toEqual([signal, signal, signal]);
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
  expect(out[2]).toContain('The workflow needs a project repo');
  expect(out[2]).toContain('or run backe loop start in its clone');
  expect(out.at(-1)).toBe('1 on hold');
  expect(out.join('\n')).not.toContain('Dispatch paused');
});

test('previewLines marks a repo that comes from the context, not from the issue', () => {
  const base = preview.items[0] as PreviewItem;
  const out = previewLines(
    { ...preview, obstacles: 0, items: [{ ...base, repo_source: 'context' }] },
    holdText,
  );
  expect(out[1]).toMatch(/task \(config\) {2}app \(context\)/);
});

test('previewLines speaks German with a German locale, obstacles included', () => {
  setLocale('de');
  const out = previewLines(preview, previewHold);
  expect(out[2]).toContain('Der Workflow braucht ein Project-Repo');
  expect(out[2]).toContain('oder backe loop start in seinem Clone ausführen');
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

  test('an order that finished in the foreground has no order line: the report said it ended', () => {
    const report = { order: 1 } as NonNullable<StartOutcome['reports']>[number];
    expect(outcomeText({ preview, order, created: false, reports: [report] }, false)).toEqual([]);
    expect(outcomeText({ preview, order, created: false }, false)).toEqual([
      'Order already running: sprint s1',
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

test('startOutcomeJson carries the notices and warnings of the link batch (repos.md §2.6)', () => {
  const notice = {
    code: 'repo_registered' as const,
    message: 'bound',
    ids: [],
    repo: 'web',
    path: '/w',
  };
  const out = startOutcomeJson({ preview, notices: [notice], warnings: ['not bound'] });
  expect(out).toMatchObject({ notices: [notice], warnings: ['not bound'] });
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
      triaged: 0,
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

  test('showNotices writes notices and warnings to stderr in text mode, nothing with --format json', () => {
    const notice = {
      code: 'repo_registered' as const,
      message: "Project repo 'web' bound to /w",
      ids: [],
    };
    const written: string[] = [];
    const { io } = fake([]);
    const stderr = (s: string) => written.push(s);
    const text = { io: { ...io, stderr }, format: 'text' } as unknown as CommandEnv;
    startUi(text, holdText).showNotices([notice], ['not bound']);
    expect(written.join('')).toContain("Project repo 'web' bound to /w");
    expect(written.join('')).toContain('not bound');
    written.length = 0;
    const json = { io: { ...io, stderr }, format: 'json' } as unknown as CommandEnv;
    startUi(json, holdText).showNotices([notice], ['not bound']);
    expect(written).toEqual([]);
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
        {
          issue: 'ab-1',
          kind: 'escalated',
          reason: 'Waiting for…',
          decision: 'ab-9',
          decision_title: 'Weiter mit ab-1?',
        },
        { issue: 'ab-2', kind: 'allowlist', reason: 'Rejected…', commands: ['npm test', 'fetch'] },
        { issue: 'ab-3', kind: 'on_hold', reason: 'On hold' },
      ].map((a) => attentionColumns(a as never)),
    ).toEqual([
      ['ab-1', 'eskaliert', 'ab-9', 'Weiter mit ab-1?', 'backe issue decide ab-9'],
      ['ab-2', 'Allowlist', 'npm test, fetch'],
      ['ab-3', 'zurückgestellt', ''],
    ]);
  });

  test('triaged questions name the answer or invalid, the asking issue and the veto command', () => {
    setLocale('de');
    expect(
      [
        {
          id: 'ab-5',
          title: 'Runden?',
          route: 'answered',
          chosen: 'B',
          chosen_title: 'Cent-Reste sammeln',
          asked_by: 'ab-1',
        },
        { id: 'ab-7', title: 'Ohne Titel?', route: 'answered', chosen: 'A' },
        {
          id: 'ab-8',
          title: 'Welche?',
          route: 'answered',
          chosen: ['a', 'b'],
          chosen_title: ['Eins', 'Zwei'],
        },
        { id: 'ab-9', title: 'Eigen?', route: 'answered', own: 'Beides, nach Gewicht' },
        { id: 'ab-6', title: 'Doppelt?', route: 'invalid' },
      ].map((t) => triagedColumns(t as never)),
    ).toEqual([
      ['ab-5', 'Runden?', 'B · Cent-Reste sammeln', 'für ab-1', 'Veto: backe issue reopen ab-5'],
      ['ab-7', 'Ohne Titel?', 'A', '', 'Veto: backe issue reopen ab-7'],
      ['ab-8', 'Welche?', 'a, b · Eins, Zwei', '', 'Veto: backe issue reopen ab-8'],
      ['ab-9', 'Eigen?', 'Beides, nach Gewicht', '', 'Veto: backe issue reopen ab-9'],
      ['ab-6', 'Doppelt?', 'ungültig', '', 'Veto: backe issue reopen ab-6'],
    ]);
  });
});

test('runColumns names an asking run with the end of its live window and a parked run, in both languages', () => {
  const run = {
    id: 'bs-ab-1-build-1',
    issue: 'ab-1',
    phase: 'build',
    slot: 'bs-w1',
    harness: 'fake',
    status: 'running' as const,
    started_at: '2026-06-01T10:00:00.000Z',
    heartbeat_at: '2026-06-01T10:01:00.000Z',
  };
  const asking = { ...run, asking_until: '2026-06-01T12:00:00.000Z' };
  const parked = { ...run, status: 'parked' as const, ended_at: '2026-06-01T12:00:00.000Z' };
  setLocale('en');
  expect([run, asking, parked].map(runColumns)).toEqual([
    ['bs-ab-1-build-1', 'ab-1', 'build', 'bs-w1', 'running', '2026-06-01T10:01:00.000Z'],
    [
      'bs-ab-1-build-1',
      'ab-1',
      'build',
      'bs-w1',
      'asking until 2026-06-01T12:00:00.000Z',
      '2026-06-01T10:01:00.000Z',
    ],
    ['bs-ab-1-build-1', 'ab-1', 'build', 'bs-w1', 'parked', '2026-06-01T10:01:00.000Z'],
  ]);
  setLocale('de');
  expect([asking, parked].map((r) => runColumns(r)[4])).toEqual([
    'fragt bis 2026-06-01T12:00:00.000Z',
    'geparkt',
  ]);
  setLocale('en');
});

test('pausedReasonLines says why the Backstube paused a repo and how to go on, in both languages', () => {
  const queue = {
    repo: 'webapp',
    target: 'main',
    paused: true,
    paused_reason: {
      kind: 'verify_base' as const,
      target: 'main',
      sha: '0123456789abcdef',
      log: '/loop/logs/verify-base-webapp.log',
    },
    pending: [],
  };
  setLocale('en');
  expect(pausedReasonLines([queue, { ...queue, repo: 'api', paused_reason: undefined }])).toEqual([
    'webapp: verify fails on main itself (0123456), without the work of any issue',
    '  Log: /loop/logs/verify-base-webapp.log',
    '  Once fixed: backe loop resume --repo webapp',
  ]);
  setLocale('de');
  expect(pausedReasonLines([queue])[0]).toBe(
    'webapp: verify scheitert auf main selbst (0123456), ohne die Arbeit eines Issues',
  );
  setLocale('en');
});

test('harnessPauseLines says why the brake paused everything and how to go on, in both languages', () => {
  const paused = {
    all: true,
    repos: [],
    harness: { harness: 'claude', runs: ['r-1', 'r-2', 'r-3'] },
  };
  setLocale('en');
  expect(harnessPauseLines({ all: true, repos: [] })).toEqual([]);
  expect(harnessPauseLines(paused)).toEqual([
    'claude: 3 sessions in a row ended without completing a prompt turn (r-1, r-2, r-3)',
    '  Once fixed: backe loop resume',
  ]);
  setLocale('de');
  expect(harnessPauseLines(paused)[0]).toBe(
    'claude: 3 Sessions endeten in Folge, ohne einen Prompt-Turn abzuschließen (r-1, r-2, r-3)',
  );
  setLocale('en');
});

test('shiftLines names the shift with its start and, once ended, its end, in both languages', () => {
  const open = { id: 'u1', started_at: '2026-06-01T10:00:00.000Z', issues: [] };
  const ended = { ...open, ended_at: '2026-06-01T11:00:00.000Z' };
  setLocale('en');
  expect(shiftLines(undefined)).toEqual([]);
  expect(shiftLines(open)).toEqual(['shift: u1, since 2026-06-01T10:00:00.000Z']);
  expect(shiftLines(ended)).toEqual([
    'shift: u1, since 2026-06-01T10:00:00.000Z, ended 2026-06-01T11:00:00.000Z',
  ]);
  setLocale('de');
  expect(shiftLines(open)).toEqual(['Schicht: u1, seit 2026-06-01T10:00:00.000Z']);
  expect(shiftLines(ended)).toEqual([
    'Schicht: u1, seit 2026-06-01T10:00:00.000Z, beendet 2026-06-01T11:00:00.000Z',
  ]);
  setLocale('en');
});
