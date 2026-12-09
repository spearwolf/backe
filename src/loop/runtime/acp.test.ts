import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import pkg from '../../../package.json' with { type: 'json' };
import { type FakeScript, fakeAgentCommand, readRecord } from '../../../test/helpers/acp.ts';
import { tempDir } from '../../../test/helpers/backlog.ts';
import { lifeline } from '../../../test/helpers/process.ts';
import type { PhaseStatus } from '../issue-view.ts';
import {
  type AcpDeps,
  type AcpHarness,
  AcpRuntime,
  agentEnv,
  FOLLOW_UP_PROMPT,
  parseEtime,
  withGuard,
} from './acp.ts';
import type { AskForm, RuntimeEvent, SpawnSpec } from './types.ts';

const groups: number[] = [];
/** Einzelne Prozesse außerhalb jeder Testgruppe (`sleep-escape`). */
const pids: number[] = [];

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const pgid of groups.splice(0)) {
    try {
      process.kill(-pgid, 'SIGKILL');
    } catch {
      // Gruppe schon leer.
    }
  }
  for (const pid of pids.splice(0)) {
    if (pid <= 0) continue; // `kill(0)` träfe die eigene Prozessgruppe.
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // schon tot
    }
  }
});

const pgidOf = (handle: string): number => Number(handle.split(':')[1]);

/** Ein Versprechen, das der Test von außen erfüllt. */
function gate<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Wartet auf `onExit` eines Handles und zählt, wie oft er kam. */
function watchExits(rt: AcpRuntime) {
  const count = new Map<string, number>();
  const waiters = new Map<string, () => void>();
  rt.onExit((handle) => {
    count.set(handle, (count.get(handle) ?? 0) + 1);
    waiters.get(handle)?.();
  });
  return {
    exited: (handle: string) =>
      count.has(handle)
        ? Promise.resolve()
        : new Promise<void>((resolve) => waiters.set(handle, resolve)),
    count: (handle: string) => count.get(handle) ?? 0,
  };
}

type Setup = {
  rt: AcpRuntime;
  events: RuntimeEvent[];
  dir: string;
  record: string;
  logs: string;
  spec: (over?: Partial<SpawnSpec>) => SpawnSpec;
  spawn: (over?: Partial<SpawnSpec>) => Promise<string>;
  exits: ReturnType<typeof watchExits>;
  deps: AcpDeps;
};

async function setup(
  script: FakeScript,
  opts: {
    harness?: Partial<AcpHarness>;
    phaseStatus?: AcpDeps['phaseStatus'];
    deps?: Partial<AcpDeps>;
  } = {},
): Promise<Setup> {
  const dir = await tempDir();
  const { command, record } = fakeAgentCommand(script, dir);
  const events: RuntimeEvent[] = [];
  const logs = join(dir, 'logs');
  const deps: AcpDeps = {
    harness: () => ({ command, ...opts.harness }),
    phaseStatus: opts.phaseStatus ?? (async () => 'done'),
    env: process.env,
    report: (e) => events.push(e),
    ask: async () => undefined,
    logs,
    ...opts.deps,
  };
  const rt = new AcpRuntime(deps);
  const exits = watchExits(rt);
  const spec = (over: Partial<SpawnSpec> = {}): SpawnSpec => ({
    run: 'run-1',
    issue: 'bk-1',
    phase: 'build',
    slot: 'bs-w1',
    harness: 'fake',
    prompt: 'Start the build phase of bk-1.',
    cwd: dir,
    mode: 'worktree',
    addDirs: [],
    env: {},
    mcpServers: [],
    allow: [],
    ...over,
  });
  const spawn = async (over: Partial<SpawnSpec> = {}) => {
    const handle = await rt.spawn(spec(over));
    groups.push(pgidOf(handle));
    return handle;
  };
  return { rt, events, dir, record, logs, spec, spawn, exits, deps };
}

test('a spec with a guard adds it as PreToolUse hook for Bash to the session settings, next to session_meta', async () => {
  const meta = {
    claudeCode: {
      options: {
        settings: {
          remoteControlAtStartup: false,
          hooks: {
            PreToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: 'own' }] }],
          },
        },
      },
    },
  };
  const s = await setup({ turns: [{}] }, { harness: { mode: 'auto', sessionMeta: meta } });
  const handle = await s.spawn({ guard: "'/usr/bin/backe' 'loop' 'guard'" });
  await s.exits.exited(handle);

  const created = (await readRecord(s.record)).find((r) => r.method === 'session/new')?.params;
  expect((created as { _meta: unknown })._meta).toEqual({
    claudeCode: {
      options: {
        settings: {
          remoteControlAtStartup: false,
          hooks: {
            PreToolUse: [
              { matcher: 'Edit', hooks: [{ type: 'command', command: 'own' }] },
              {
                matcher: 'Bash',
                hooks: [{ type: 'command', command: "'/usr/bin/backe' 'loop' 'guard'" }],
              },
            ],
          },
        },
      },
    },
  });
  // Die Config des Harness bleibt, wie sie war: Der Hook gilt nur dieser Session.
  expect(meta.claudeCode.options.settings.hooks.PreToolUse).toHaveLength(1);
});

test('a guard without session_meta still reaches the session', async () => {
  const s = await setup({ turns: [{}] }, { harness: { mode: 'auto' } });
  const handle = await s.spawn({ guard: 'guard-cmd' });
  await s.exits.exited(handle);

  const created = (await readRecord(s.record)).find((r) => r.method === 'session/new')?.params;
  expect((created as { _meta: unknown })._meta).toEqual({
    claudeCode: {
      options: {
        settings: {
          hooks: {
            PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'guard-cmd' }] }],
          },
        },
      },
    },
  });
});

/** Anfragen an den Agenten ohne die Antwortzeilen, die der Fake zusätzlich protokolliert. */
const requests = async (record: string, method: string) =>
  (await readRecord(record)).filter((r) => r.method === method && r.result === undefined);

test('spawn starts its own group and sends initialize, session/new, set_mode and the start prompt', async () => {
  const asked = gate<void>();
  const status = gate<PhaseStatus>();
  const meta = { claudeCode: { options: { settings: { remoteControlAtStartup: false } } } };
  const started = new Date();
  const s = await setup(
    { turns: [{}], capabilities: { additionalDirectories: true } },
    {
      harness: { mode: 'default', sessionMeta: meta },
      phaseStatus: async () => {
        asked.resolve();
        return status.promise;
      },
      deps: { now: () => started },
    },
  );
  const handle = await s.spawn({
    addDirs: ['/extra'],
    mcpServers: [
      { name: 'backe', command: ['/usr/bin/backe', 'mcp'], env: { BACKE_USER: 'bs-w1' } },
    ],
  });
  expect(handle).toBe(`acp:${pgidOf(handle)}:${started.getTime()}`);
  await asked.promise;
  const pgid = Number(
    execFileSync('ps', ['-o', 'pgid=', '-p', String(pgidOf(handle))], { encoding: 'utf8' }).trim(),
  );
  expect(pgid).toBe(pgidOf(handle));
  expect(await s.rt.alive(handle)).toBe(true);
  expect(await s.rt.list()).toEqual([handle]);

  status.resolve('done');
  await s.exits.exited(handle);
  expect(s.exits.count(handle)).toBe(1);
  expect(await s.rt.alive(handle)).toBe(false);

  const rec = await readRecord(s.record);
  expect(rec.find((r) => r.method === 'initialize')?.params).toEqual({
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    clientInfo: { name: 'backe', version: pkg.version },
  });
  expect(rec.find((r) => r.method === 'session/new')?.params).toEqual({
    cwd: s.dir,
    mcpServers: [
      {
        name: 'backe',
        command: '/usr/bin/backe',
        args: ['mcp'],
        env: [{ name: 'BACKE_USER', value: 'bs-w1' }],
      },
    ],
    additionalDirectories: ['/extra'],
    _meta: meta,
  });
  const order = rec.filter((r) => r.result === undefined).map((r) => r.method);
  expect(order.indexOf('session/set_mode')).toBeLessThan(order.indexOf('session/prompt'));
  expect(rec.find((r) => r.method === 'session/set_mode')?.params).toEqual({
    sessionId: 'fake-session-1',
    modeId: 'default',
  });
  const prompts = await requests(s.record, 'session/prompt');
  expect(prompts.map((p) => p.params)).toEqual([
    {
      sessionId: 'fake-session-1',
      prompt: [{ type: 'text', text: 'Start the build phase of bk-1.' }],
    },
  ]);
  expect(s.events).toEqual([
    {
      run: 'run-1',
      kind: 'session',
      status: 'succeeded',
      payload: {
        handle,
        session_id: 'fake-session-1',
        mode: { id: 'default', state: 'set' },
        additional_directories: 'passed',
      },
    },
    { run: 'run-1', kind: 'turn', status: 'succeeded', payload: {} },
  ]);
});

test.each([
  {
    name: 'mode not offered, capability missing',
    mode: 'plan',
    capability: false,
    addDirs: ['/extra'],
    payload: {
      mode: { id: 'plan', state: 'not_offered' },
      additional_directories: 'not_supported',
    },
  },
  {
    name: 'mode already active',
    mode: 'auto',
    capability: true,
    addDirs: [],
    payload: { mode: { id: 'auto', state: 'active' }, additional_directories: 'none' },
  },
  {
    name: 'mode offered as config option',
    mode: 'plan',
    modesAs: 'config_option' as const,
    capability: false,
    addDirs: [],
    payload: { mode: { id: 'plan', state: 'set' }, additional_directories: 'none' },
  },
  {
    name: 'mode active as config option',
    mode: 'build',
    modesAs: 'config_option' as const,
    capability: false,
    addDirs: [],
    payload: { mode: { id: 'build', state: 'active' }, additional_directories: 'none' },
  },
  {
    name: 'no mode configured',
    mode: undefined,
    capability: false,
    addDirs: [],
    payload: { additional_directories: 'none' },
  },
])('session event: $name', async ({ mode, modesAs, capability, addDirs, payload }) => {
  const s = await setup(
    { turns: [{}], capabilities: { additionalDirectories: capability }, modesAs },
    { harness: mode === undefined ? {} : { mode } },
  );
  const handle = await s.spawn({ addDirs });
  await s.exits.exited(handle);
  const rec = await readRecord(s.record);
  const created = rec.find((r) => r.method === 'session/new')?.params as Record<string, unknown>;
  expect('additionalDirectories' in created).toBe(capability);
  expect('_meta' in created).toBe(false);
  const setMode = rec.filter((r) => r.method === 'session/set_mode').map((r) => r.params);
  expect(setMode).toEqual(
    payload.mode?.state === 'set' ? [{ sessionId: 'fake-session-1', modeId: mode }] : [],
  );
  expect(s.events).toEqual([
    {
      run: 'run-1',
      kind: 'session',
      status: 'succeeded',
      payload: { handle, session_id: 'fake-session-1', ...payload },
    },
    { run: 'run-1', kind: 'turn', status: 'succeeded', payload: {} },
  ]);
});

test('a phase model the harness offers is set via session/set_config_option before the start prompt', async () => {
  const s = await setup({ turns: [{}] });
  const handle = await s.spawn({ model: 'opus' });
  await s.exits.exited(handle);
  const rec = await readRecord(s.record);
  const methods = rec.filter((r) => r.result === undefined).map((r) => r.method);
  expect(methods.indexOf('session/set_config_option')).toBeLessThan(
    methods.indexOf('session/prompt'),
  );
  expect(rec.find((r) => r.method === 'session/set_config_option')?.params).toEqual({
    sessionId: 'fake-session-1',
    configId: 'model',
    value: 'opus',
  });
  expect(s.events[0]?.payload).toMatchObject({ model: { id: 'opus', state: 'set' } });
});

test('a phase model already current is not set again', async () => {
  const s = await setup({ turns: [{}] });
  const handle = await s.spawn({ model: 'default' });
  await s.exits.exited(handle);
  expect(await requests(s.record, 'session/set_config_option')).toEqual([]);
  expect(s.events[0]?.payload).toMatchObject({ model: { id: 'default', state: 'active' } });
});

test('a phase model the harness does not offer sends no prompt: turn_end failed names model and offer', async () => {
  const s = await setup({ turns: [{}] });
  const handle = await s.spawn({ model: 'gpt-9' });
  await s.exits.exited(handle);
  expect(await requests(s.record, 'session/prompt')).toEqual([]);
  expect(s.events).toEqual([
    {
      run: 'run-1',
      kind: 'turn_end',
      status: 'failed',
      payload: {
        reason: 'error',
        message: expect.stringMatching(/gpt-9.*default, opus, sonnet/),
      },
    },
  ]);
});

test('a phase still running gets exactly one follow-up prompt, then turn_end failed', async () => {
  const phaseStatus = vi.fn(async (): Promise<PhaseStatus> => 'running');
  const s = await setup({ turns: [{}, {}, {}] }, { phaseStatus });
  const handle = await s.spawn();
  await s.exits.exited(handle);
  const prompts = await requests(s.record, 'session/prompt');
  expect(prompts.map((p) => (p.params as { prompt: unknown }).prompt)).toEqual([
    [{ type: 'text', text: 'Start the build phase of bk-1.' }],
    [{ type: 'text', text: FOLLOW_UP_PROMPT }],
  ]);
  expect(FOLLOW_UP_PROMPT).toBe(
    'Finish the phase according to the backstube-worker contract, or report failed.',
  );
  expect(phaseStatus).toHaveBeenCalledTimes(2);
  expect(s.events.map((e) => [e.kind, e.status, e.payload])).toEqual([
    ['session', 'succeeded', expect.anything()],
    ['turn', 'succeeded', {}],
    ['follow_up', 'succeeded', { status: 'running' }],
    ['turn_end', 'failed', { reason: 'still_running' }],
  ]);
});

test('a completed start prompt is reported once as turn, before any follow-up', async () => {
  const s = await setup({ turns: [{}, {}] }, { phaseStatus: async () => 'running' });
  const handle = await s.spawn();
  await s.exits.exited(handle);
  expect(s.events.map((e) => [e.kind, e.status])).toEqual([
    ['session', 'succeeded'],
    ['turn', 'succeeded'],
    ['follow_up', 'succeeded'],
    ['turn_end', 'failed'],
  ]);
  expect(s.events[1]).toEqual({ run: 'run-1', kind: 'turn', status: 'succeeded', payload: {} });
});

test('a worker that finishes after the follow-up prompt gets no turn_end', async () => {
  const answers: PhaseStatus[] = ['running', 'done'];
  const s = await setup({ turns: [{}, {}] }, { phaseStatus: async () => answers.shift() });
  const handle = await s.spawn();
  await s.exits.exited(handle);
  expect(await requests(s.record, 'session/prompt')).toHaveLength(2);
  expect(s.events.map((e) => e.kind)).toEqual(['session', 'turn', 'follow_up']);
});

test.each<PhaseStatus | undefined>(['asking', 'waiting', 'failed', 'stalled', undefined])(
  'phaseStatus %s ends the session without a follow-up prompt',
  async (status) => {
    const s = await setup({ turns: [{}, {}] }, { phaseStatus: async () => status });
    const handle = await s.spawn();
    await s.exits.exited(handle);
    expect(await requests(s.record, 'session/prompt')).toHaveLength(1);
    expect(s.events.map((e) => e.kind)).toEqual(['session', 'turn']);
  },
);

test.each([
  ['after the start prompt', [] as PhaseStatus[], 1],
  ['after the follow-up prompt', ['running'] as PhaseStatus[], 2],
])(
  'an unreadable phase status %s ends the session with turn_end status_unreadable',
  async (_n, before, prompts) => {
    const answers = [...before];
    const s = await setup(
      { turns: [{}, {}] },
      {
        phaseStatus: async () => {
          const next = answers.shift();
          if (next === undefined) throw new Error('slot copy unreadable');
          return next;
        },
      },
    );
    const handle = await s.spawn();
    await s.exits.exited(handle);
    expect(await requests(s.record, 'session/prompt')).toHaveLength(prompts);
    expect(s.events.at(-1)).toEqual({
      run: 'run-1',
      kind: 'turn_end',
      status: 'failed',
      payload: { reason: 'status_unreadable', message: 'slot copy unreadable' },
    });
  },
);

test('the allowlist decides permission requests, a rejection is reported', async () => {
  const s = await setup({
    turns: [
      {
        permissions: [
          { kind: 'execute', rawInput: { command: 'git status' } },
          { kind: 'execute', rawInput: { command: 'git push origin main' } },
        ],
      },
    ],
  });
  const handle = await s.spawn({ allow: ['execute:git *'] });
  await s.exits.exited(handle);
  const answers = (await readRecord(s.record))
    .filter((r) => r.method === 'session/request_permission')
    .map((r) => r.result);
  expect(answers).toEqual([
    { outcome: { outcome: 'selected', optionId: 'allow-once' } },
    { outcome: { outcome: 'selected', optionId: 'reject' } },
  ]);
  expect(s.events.filter((e) => e.kind === 'permission')).toEqual([
    {
      run: 'run-1',
      kind: 'permission',
      status: 'skipped',
      payload: {
        view: { kind: 'execute', command: 'git push origin main', paths: [] },
        reason: 'denylist',
      },
    },
  ]);
});

describe('elicitation (rueckfragen.md §2.2, §2.3)', () => {
  /** Ein `AskUserQuestion`-Formular mit einer Frage, wie der Adapter 0.113.0 es baut. */
  const colour = {
    message: 'Which colour?',
    requestedSchema: {
      type: 'object',
      properties: {
        question_0: {
          type: 'string',
          title: 'Colour',
          oneOf: [
            { const: 'blue', title: 'blue', description: 'calm' },
            { const: 'red', title: 'red' },
          ],
        },
        question_0_custom: { type: 'string', title: 'Other' },
      },
    },
  };
  const colourQuestions = [
    {
      field: 'question_0',
      header: 'Colour',
      question: 'Which colour?',
      multi: false,
      options: [{ label: 'blue', description: 'calm' }, { label: 'red' }],
    },
  ];
  const elicitations = async (record: string) =>
    (await readRecord(record))
      .filter((r) => r.method === 'elicitation/create')
      .map((r) => ({ id: (r.params as { toolCallId?: string }).toolCallId, result: r.result }));
  const declined = (tool_call_id: string | null, reason: string, message?: unknown) => ({
    run: 'run-1',
    kind: 'elicitation',
    status: 'skipped',
    payload: { tool_call_id, declined: reason, ...(message === undefined ? {} : { message }) },
  });

  test.each([true, undefined] as const)(
    'initialize names elicitation.form exactly for spec.elicitation = %s',
    async (elicitation) => {
      const s = await setup({ turns: [{}] });
      const handle = await s.spawn(elicitation ? { elicitation } : {});
      await s.exits.exited(handle);
      const init = (await readRecord(s.record)).find((r) => r.method === 'initialize')?.params as {
        clientCapabilities: Record<string, unknown>;
      };
      expect(init.clientCapabilities).toEqual({
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        ...(elicitation ? { elicitation: { form: {} } } : {}),
      });
    },
  );

  test.each([
    {
      name: 'a question of Claude Code itself (confirm_)',
      ask: { toolCallId: 'confirm_1', form: colour },
      over: { elicitation: true as const },
      event: declined('confirm_1', 'confirm'),
    },
    {
      name: 'a question of Claude Code itself on another tool call (confirm_)',
      ask: { toolCallId: 'confirm_2', toolName: 'Bash', form: colour },
      over: { elicitation: true as const },
      event: declined('confirm_2', 'confirm'),
    },
    {
      name: 'another tool',
      ask: { toolCallId: 't-1', toolName: 'ExitPlanMode', form: colour },
      over: { elicitation: true as const },
      event: declined('t-1', 'not_ask_user_question'),
    },
    {
      name: 'an MCP form',
      ask: {
        toolCallId: null,
        form: {
          message: 'Your token?',
          requestedSchema: { type: 'object', properties: { token: { type: 'string' } } },
        },
      },
      over: { elicitation: true as const },
      event: declined(null, 'not_ask_user_question'),
    },
    {
      name: 'a form with a single option',
      ask: {
        toolCallId: 't-1',
        form: {
          message: 'Which colour?',
          requestedSchema: {
            type: 'object',
            properties: { question_0: { type: 'string', oneOf: [{ const: 'blue' }] } },
          },
        },
      },
      over: { elicitation: true as const },
      event: declined('t-1', 'invalid_form'),
    },
    {
      name: 'a session without the capability',
      ask: { toolCallId: 't-1', form: colour },
      over: {},
      event: declined('t-1', 'intake_failed', 'session was started without elicitation'),
    },
  ])('$name gets decline and an elicitation event', async ({ ask, over, event }) => {
    const intake = vi.fn(async () => undefined);
    const s = await setup({ turns: [{ ask: [ask] }] }, { deps: { ask: intake } });
    const handle = await s.spawn(over);
    await s.exits.exited(handle);
    expect((await elicitations(s.record)).map((e) => e.result)).toEqual([{ action: 'decline' }]);
    expect(s.events.filter((e) => e.kind === 'elicitation')).toEqual([event]);
    expect(intake).not.toHaveBeenCalled();
  });

  test('an AskUserQuestion goes to deps.ask with the text since the last tool call; answer accepts it once', async () => {
    const asked = gate<{ spec: SpawnSpec; form: AskForm }>();
    const intake = gate<void>();
    const s = await setup(
      {
        turns: [
          {
            updates: 1,
            ask: [
              { toolCallId: 't-1', toolName: 'Read', text: 'Reading the spec. ' },
              { toolCallId: 't-2', text: 'The spec leaves the colour open.', form: colour },
            ],
          },
        ],
      },
      {
        deps: {
          ask: (spec, form) => {
            asked.resolve({ spec, form });
            return intake.promise;
          },
        },
      },
    );
    const handle = await s.spawn({ elicitation: true });

    const { spec, form } = await asked.promise;
    expect(spec.run).toBe('run-1');
    expect(form).toEqual({
      toolCallId: 't-2',
      questions: colourQuestions,
      context: 'The spec leaves the colour open.',
    });
    // Angenommen ist die Frage erst, wenn `deps.ask` sie geschrieben hat.
    expect(s.rt.asking(handle)).toBe(false);
    expect(s.rt.answer(handle, { question_0: 'blue' })).toBe(false);
    intake.resolve();
    // Die Runtime wartet direkt auf dieses Versprechen; ihre Fortsetzung läuft vor dieser.
    await intake.promise;
    expect(s.rt.asking(handle)).toBe(true);

    expect(s.rt.answer(handle, { question_0: 'blue' })).toBe(true);
    expect(s.rt.asking(handle)).toBe(false);
    expect(s.rt.answer(handle, { question_0: 'red' })).toBe(false);
    await s.exits.exited(handle);

    expect(await elicitations(s.record)).toEqual([
      { id: 't-2', result: { action: 'accept', content: { question_0: 'blue' } } },
    ]);
    expect(s.events.map((e) => e.kind)).toEqual(['session', 'turn']);
  });

  test('the worker context keeps the last 4000 characters', async () => {
    const asked = gate<AskForm>();
    const text = `${'x'.repeat(5000)}end`;
    const s = await setup(
      { turns: [{ ask: [{ text, form: colour }] }] },
      {
        deps: {
          ask: async (_spec, form) => {
            asked.resolve(form);
            throw new Error('enough');
          },
        },
      },
    );
    const handle = await s.spawn({ elicitation: true });
    const { context } = await asked.promise;
    await s.exits.exited(handle);
    expect(context).toBe(`…${text.slice(-3999)}`);
  });

  test('deps.ask failing declines with intake_failed and its message', async () => {
    const s = await setup(
      { turns: [{ ask: [{ toolCallId: 't-1', form: colour }] }] },
      {
        deps: {
          ask: async () => {
            throw new Error('issue is not running');
          },
        },
      },
    );
    const handle = await s.spawn({ elicitation: true });
    await s.exits.exited(handle);
    expect((await elicitations(s.record)).map((e) => e.result)).toEqual([{ action: 'decline' }]);
    expect(s.events.filter((e) => e.kind === 'elicitation')).toEqual([
      declined('t-1', 'intake_failed', 'issue is not running'),
    ]);
    expect(s.rt.asking(handle)).toBe(false);
  });

  test('a second elicitation while one is open is declined as busy', async () => {
    const intake = vi.fn(async () => undefined);
    const busy = gate<void>();
    const s = await setup(
      {
        turns: [
          {
            ask: [
              { toolCallId: 't-1', form: colour },
              { toolCallId: 't-2', form: colour },
            ],
          },
        ],
      },
      {
        deps: {
          ask: intake,
          report: (e) => {
            s.events.push(e);
            if (e.kind === 'elicitation') busy.resolve();
          },
        },
      },
    );
    const handle = await s.spawn({ elicitation: true });
    await busy.promise;
    expect(s.rt.asking(handle)).toBe(true);
    expect(s.rt.answer(handle, { question_0: 'red' })).toBe(true);
    await s.exits.exited(handle);

    expect(intake).toHaveBeenCalledTimes(1);
    expect(s.events.filter((e) => e.kind === 'elicitation')).toEqual([declined('t-2', 'busy')]);
    expect(await elicitations(s.record)).toEqual(
      expect.arrayContaining([
        { id: 't-2', result: { action: 'decline' } },
        { id: 't-1', result: { action: 'accept', content: { question_0: 'red' } } },
      ]),
    );
  });

  test('an elicitation arriving while the session is being killed is declined before deps.ask', async () => {
    const intake = vi.fn(async () => undefined);
    const second = gate<void>();
    let rt: AcpRuntime | undefined;
    let handle = '';
    const s = await setup(
      {
        turns: [
          {
            ask: [
              { toolCallId: 'confirm_1', form: colour },
              { toolCallId: 't-2', form: colour },
            ],
          },
        ],
      },
      {
        deps: {
          ask: intake,
          report: (e) => {
            s.events.push(e);
            if (e.kind !== 'elicitation') return;
            // Die erste Ablehnung startet `kill`; die zweite Elicitation liegt schon in der Leitung.
            if ((e.payload as { declined: string }).declined === 'confirm') void rt?.kill(handle);
            else second.resolve();
          },
        },
      },
    );
    rt = s.rt;
    handle = await s.spawn({ elicitation: true });
    await second.promise;
    await s.exits.exited(handle);

    expect(intake).not.toHaveBeenCalled();
    expect(s.events.filter((e) => e.kind === 'elicitation')).toEqual([
      declined('confirm_1', 'confirm'),
      declined('t-2', 'intake_failed', 'session is ending'),
    ]);
  });

  test('a session that ends with an open elicitation is no longer asking', async () => {
    const asked = gate<void>();
    const intake = gate<void>();
    const s = await setup(
      { turns: [{ ask: [{ form: colour }] }] },
      {
        deps: {
          ask: () => {
            asked.resolve();
            return intake.promise;
          },
        },
      },
    );
    const handle = await s.spawn({ elicitation: true });
    await asked.promise;
    intake.resolve();
    await intake.promise;
    expect(s.rt.asking(handle)).toBe(true);
    await s.rt.kill(handle);
    await s.exits.exited(handle);
    expect(s.rt.asking(handle)).toBe(false);
    expect(s.rt.answer(handle, { question_0: 'blue' })).toBe(false);
  });

  describe('park and resume (rueckfragen.md §2.5, §3.8)', () => {
    /** `deps.ask`, das die Rückfrage annimmt; nach `opened()` ist sie offen (`asking`). */
    function intake() {
      const asked = gate<void>();
      const written = gate<void>();
      return {
        ask: () => {
          asked.resolve();
          return written.promise;
        },
        opened: async () => {
          await asked.promise;
          written.resolve();
          // Die Runtime wartet direkt auf dieses Versprechen; ihre Fortsetzung läuft vor dieser.
          await written.promise;
        },
      };
    }

    test('park withdraws the open question by session/cancel: no answer, no follow-up, no turn_end, onExit', async () => {
      const take = intake();
      const phaseStatus = vi.fn(async (): Promise<PhaseStatus> => 'running');
      const s = await setup(
        { turns: [{ ask: [{ form: colour }] }, {}] },
        { phaseStatus, deps: { ask: take.ask } },
      );
      const handle = await s.spawn({ elicitation: true });
      await take.opened();
      expect(s.rt.asking(handle)).toBe(true);

      await s.rt.park(handle);
      expect(s.rt.asking(handle)).toBe(false);
      expect(s.rt.answer(handle, { question_0: 'blue' })).toBe(false);
      await s.exits.exited(handle);

      const rec = await readRecord(s.record);
      expect(rec.filter((r) => r.method === 'session/cancel').map((r) => r.params)).toEqual([
        { sessionId: 'fake-session-1' },
      ]);
      expect(rec.filter((r) => r.method === '$/cancel_request')).toHaveLength(1);
      expect(await elicitations(s.record)).toEqual([]);
      expect(await requests(s.record, 'session/prompt')).toHaveLength(1);
      expect(
        rec
          .filter((r) => r.method === 'session/prompt' && r.result !== undefined)
          .map((r) => r.result),
      ).toEqual([{ stopReason: 'cancelled' }]);
      // Der Status wird nach dem Turn noch gelesen, der Folge-Prompt bleibt trotzdem aus.
      expect(phaseStatus).toHaveBeenCalledTimes(1);
      expect(s.events.map((e) => e.kind)).toEqual(['session']);
    });

    test('park ends the group after graceMs when the agent ignores session/cancel', async () => {
      const take = intake();
      const s = await setup(
        { turns: [{ ask: [{ form: colour }], ignoreCancel: true }] },
        { deps: { ask: take.ask, graceMs: 1000 } },
      );
      const handle = await s.spawn({ elicitation: true });
      await take.opened();
      const pgid = pgidOf(handle);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const kill = vi.spyOn(process, 'kill');
      let parked = false;
      const park = s.rt.park(handle).then(() => {
        parked = true;
      });
      await vi.advanceTimersByTimeAsync(999);
      expect(kill).not.toHaveBeenCalled();
      expect(parked).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await park;
      expect(kill.mock.calls).toEqual([[-pgid, 'SIGTERM']]);
      await s.exits.exited(handle);
      expect(await elicitations(s.record)).toEqual([]);
      expect(s.events.map((e) => e.kind)).toEqual(['session']);
    });

    test.each([
      {
        when: 'after the start prompt',
        before: [] as PhaseStatus[],
        kinds: ['session', 'turn'],
        prompts: 1,
      },
      {
        when: 'after the follow-up prompt',
        before: ['running'] as PhaseStatus[],
        kinds: ['session', 'turn', 'follow_up'],
        prompts: 2,
      },
    ])(
      'park while the phase status $when is pending: no further prompt, no turn_end',
      async ({ before, kinds, prompts }) => {
        const answers = [...before];
        const asked = gate<void>();
        const status = gate<PhaseStatus>();
        const s = await setup(
          { turns: [{}, {}, {}] },
          {
            phaseStatus: async () => {
              const next = answers.shift();
              if (next !== undefined) return next;
              asked.resolve();
              return status.promise;
            },
          },
        );
        const handle = await s.spawn();
        await asked.promise;
        const parked = s.rt.park(handle);
        status.resolve('running');
        await parked;
        await s.exits.exited(handle);
        expect(await requests(s.record, 'session/prompt')).toHaveLength(prompts);
        expect(s.events.map((e) => e.kind)).toEqual(kinds);
      },
    );

    test('park while deps.ask is writing: its failure answers nothing', async () => {
      const asked = gate<void>();
      let fail: (error: Error) => void = () => undefined;
      const written = new Promise<void>((_resolve, reject) => {
        fail = reject;
      });
      const s = await setup(
        { turns: [{ ask: [{ form: colour }] }] },
        {
          deps: {
            ask: () => {
              asked.resolve();
              return written;
            },
          },
        },
      );
      const handle = await s.spawn({ elicitation: true });
      await asked.promise;
      const parked = s.rt.park(handle);
      fail(new Error('issue is not running'));
      await parked;
      await s.exits.exited(handle);
      expect(s.events.map((e) => e.kind)).toEqual(['session']);
      expect(await elicitations(s.record)).toEqual([]);
    });

    test('park before the session exists sends no session/cancel and no prompt', async () => {
      const s = await setup({ turns: [{}] });
      const handle = await s.spawn();
      // Noch vor jeder Antwort des Agents: Die kommt erst mit dem nächsten I/O-Schritt.
      await s.rt.park(handle);
      await s.exits.exited(handle);
      const rec = await readRecord(s.record);
      expect(rec.filter((r) => r.method === 'session/cancel')).toEqual([]);
      expect(await requests(s.record, 'session/prompt')).toEqual([]);
      expect(s.events.map((e) => e.kind)).toEqual(['session']);
    });

    test('an elicitation arriving while the session is parking is declined before deps.ask', async () => {
      const intake = vi.fn(async () => undefined);
      const second = gate<void>();
      let rt: AcpRuntime | undefined;
      let handle = '';
      const s = await setup(
        {
          turns: [
            {
              ask: [
                { toolCallId: 'confirm_1', form: colour },
                { toolCallId: 't-2', form: colour },
              ],
            },
          ],
        },
        {
          deps: {
            ask: intake,
            report: (e) => {
              s.events.push(e);
              if (e.kind !== 'elicitation') return;
              // Die erste Ablehnung startet `park`; die zweite Elicitation liegt schon in der Leitung.
              if ((e.payload as { declined: string }).declined === 'confirm') void rt?.park(handle);
              else second.resolve();
            },
          },
        },
      );
      rt = s.rt;
      handle = await s.spawn({ elicitation: true });
      await second.promise;
      await s.exits.exited(handle);
      expect(intake).not.toHaveBeenCalled();
      expect(s.events.filter((e) => e.kind === 'elicitation')).toEqual([
        declined('confirm_1', 'confirm'),
        declined('t-2', 'intake_failed', 'session is ending'),
      ]);
    });

    test('park of a foreign handle ends its group like kill', async () => {
      const status = gate<PhaseStatus>();
      const asked = gate<void>();
      const s = await setup(
        { turns: [{}] },
        {
          phaseStatus: () => {
            asked.resolve();
            return status.promise;
          },
        },
      );
      const handle = await s.spawn();
      await asked.promise;
      await new AcpRuntime({ ...s.deps }).park(handle);
      await s.exits.exited(handle);
      expect(await requests(s.record, 'session/cancel')).toEqual([]);
      status.resolve('done');
    });

    const RESUME = { session: 'parked-1', prompt: 'Backstube resume. Continue.' };

    test('resume: session/resume with the setup of session/new, then mode and model as at start and the resume prompt', async () => {
      const meta = { claudeCode: { options: { settings: { remoteControlAtStartup: false } } } };
      const s = await setup(
        { turns: [{}], capabilities: { resume: true, loadSession: true } },
        { harness: { mode: 'default', sessionMeta: meta } },
      );
      const handle = await s.spawn({
        guard: 'guard-cmd',
        model: 'opus',
        mcpServers: [{ name: 'backe', command: ['/usr/bin/backe', 'mcp'], env: { A: 'b' } }],
        resume: RESUME,
      });
      await s.exits.exited(handle);

      const rec = await readRecord(s.record);
      expect(rec.filter((r) => r.method === 'session/new' || r.method === 'session/load')).toEqual(
        [],
      );
      expect(rec.find((r) => r.method === 'session/resume')?.params).toEqual({
        sessionId: 'parked-1',
        cwd: s.dir,
        mcpServers: [
          {
            name: 'backe',
            command: '/usr/bin/backe',
            args: ['mcp'],
            env: [{ name: 'A', value: 'b' }],
          },
        ],
        _meta: withGuard(meta, 'guard-cmd'),
      });
      expect(rec.find((r) => r.method === 'session/set_mode')?.params).toEqual({
        sessionId: 'parked-1',
        modeId: 'default',
      });
      expect(rec.find((r) => r.method === 'session/set_config_option')?.params).toEqual({
        sessionId: 'parked-1',
        configId: 'model',
        value: 'opus',
      });
      expect((await requests(s.record, 'session/prompt')).map((p) => p.params)).toEqual([
        { sessionId: 'parked-1', prompt: [{ type: 'text', text: RESUME.prompt }] },
      ]);
      expect(s.events).toEqual([
        {
          run: 'run-1',
          kind: 'session',
          status: 'succeeded',
          payload: {
            handle,
            session_id: 'parked-1',
            mode: { id: 'default', state: 'set' },
            model: { id: 'opus', state: 'set' },
            additional_directories: 'none',
            resume: 'resumed',
          },
        },
        { run: 'run-1', kind: 'turn', status: 'succeeded', payload: {} },
      ]);
    });

    test('only loadSession: session/load, whose replay yields no context; session event loaded', async () => {
      const asked = gate<AskForm>();
      const s = await setup(
        {
          turns: [{ ask: [{ text: 'After the load.', form: colour }] }],
          capabilities: { loadSession: true },
        },
        {
          deps: {
            ask: async (_spec, form) => {
              asked.resolve(form);
              throw new Error('enough');
            },
          },
        },
      );
      const handle = await s.spawn({ elicitation: true, resume: RESUME });
      expect((await asked.promise).context).toBe('After the load.');
      await s.exits.exited(handle);

      const rec = await readRecord(s.record);
      expect(
        rec.filter((r) => r.method === 'session/new' || r.method === 'session/resume'),
      ).toEqual([]);
      expect(rec.find((r) => r.method === 'session/load')?.params).toEqual({
        sessionId: 'parked-1',
        cwd: s.dir,
        mcpServers: [],
      });
      expect((await requests(s.record, 'session/prompt')).map((p) => p.params)).toEqual([
        { sessionId: 'parked-1', prompt: [{ type: 'text', text: RESUME.prompt }] },
      ]);
      expect(s.events.find((e) => e.kind === 'session')?.payload).toEqual({
        handle,
        session_id: 'parked-1',
        additional_directories: 'none',
        resume: 'loaded',
      });
    });

    test.each([
      {
        name: 'neither resume nor loadSession',
        script: {},
        tried: [],
        fallback: { fallback: 'not_supported' },
      },
      {
        name: 'session/resume failing',
        script: { capabilities: { resume: true }, resumeError: true as const },
        tried: ['session/resume'],
        fallback: { fallback: 'error', message: 'session not found' },
      },
      {
        name: 'session/load failing',
        script: { capabilities: { loadSession: true }, resumeError: true as const },
        tried: ['session/load'],
        fallback: { fallback: 'error', message: 'session not found' },
      },
    ])(
      '$name: session/new and the start prompt, the session event names the fallback',
      async ({ script, tried, fallback }) => {
        const s = await setup({ turns: [{}], ...script });
        const handle = await s.spawn({ resume: RESUME });
        await s.exits.exited(handle);

        const rec = await readRecord(s.record);
        expect(
          rec
            .filter((r) => r.method === 'session/resume' || r.method === 'session/load')
            .map((r) => r.method),
        ).toEqual(tried);
        expect(rec.filter((r) => r.method === 'session/new')).toHaveLength(1);
        expect((await requests(s.record, 'session/prompt')).map((p) => p.params)).toEqual([
          {
            sessionId: 'fake-session-1',
            prompt: [{ type: 'text', text: 'Start the build phase of bk-1.' }],
          },
        ]);
        expect(s.events).toEqual([
          {
            run: 'run-1',
            kind: 'session',
            status: 'succeeded',
            payload: {
              handle,
              session_id: 'fake-session-1',
              additional_directories: 'none',
              resume: fallback,
            },
          },
          { run: 'run-1', kind: 'turn', status: 'succeeded', payload: {} },
        ]);
      },
    );
  });
});

test('a throwing report does not stop the session', async () => {
  const s = await setup(
    { turns: [{ permissions: [{ kind: 'delete', locations: ['/etc/passwd'] }] }] },
    {
      deps: {
        report: () => {
          throw new Error('journal kaputt');
        },
      },
    },
  );
  const handle = await s.spawn();
  await s.exits.exited(handle);
  const answers = (await readRecord(s.record))
    .filter((r) => r.method === 'session/request_permission')
    .map((r) => r.result);
  expect(answers).toEqual([{ outcome: { outcome: 'selected', optionId: 'reject' } }]);
});

test('an agent dying mid-turn is reported by onExit, and its group with the child ends', async () => {
  const dir = await tempDir();
  const child = lifeline(dir, 'child');
  const s = await setup({
    turns: [{ child: 'sleep', childLifeline: child.path, exit: 'mid_turn' }],
  });
  const handle = await s.spawn();
  expect(await child.pid).toBeGreaterThan(0);
  await s.exits.exited(handle);
  expect(await s.rt.alive(handle)).toBe(false);
  // Das Kind endet ohne Zutun des Tests: Die Runtime selbst beendet die Gruppe des toten Agenten.
  await child.gone;
  await s.rt.kill(handle);
  expect(s.events.at(-1)).toMatchObject({
    kind: 'turn_end',
    status: 'failed',
    payload: { reason: 'error', message: expect.any(String) },
  });
});

test('an agent ending by itself after the turn takes its group and child along', async () => {
  const dir = await tempDir();
  const child = lifeline(dir, 'child');
  const status = gate<PhaseStatus>();
  const s = await setup(
    { turns: [{ child: 'sleep', childLifeline: child.path, exit: 'after_turn' }] },
    { phaseStatus: () => status.promise },
  );
  const handle = await s.spawn();
  await child.pid;
  await s.exits.exited(handle);
  expect(await s.rt.list()).toEqual([]);
  // `phaseStatus` hängt noch: Nicht `drive`, sondern das Prozessende beendet die Gruppe.
  await child.gone;
  await s.rt.kill(handle);
  status.resolve('done');
});

test('a child inheriting stdout does not keep the session: group ended, turn_end failed', async () => {
  const dir = await tempDir();
  const child = lifeline(dir, 'child');
  const ended = gate<void>();
  const events: RuntimeEvent[] = [];
  const s = await setup(
    { turns: [{ child: 'sleep-inherit', childLifeline: child.path, exit: 'mid_turn' }] },
    {
      deps: {
        report: (e) => {
          events.push(e);
          if (e.kind === 'turn_end') ended.resolve();
        },
      },
    },
  );
  const handle = await s.spawn();
  await child.pid;
  await s.exits.exited(handle);
  await child.gone;
  await ended.promise;
  expect(events.at(-1)).toMatchObject({
    kind: 'turn_end',
    status: 'failed',
    payload: { reason: 'error' },
  });
  expect(await s.rt.list()).toEqual([]);
});

test('a descendant outside the group holding stdout open gets the pipe closed after the grace period', async () => {
  const ended = gate<void>();
  const events: RuntimeEvent[] = [];
  const s = await setup(
    { turns: [{ child: 'sleep-escape', exit: 'mid_turn' }] },
    {
      deps: {
        graceMs: 1000,
        report: (e) => {
          events.push(e);
          if (e.kind === 'turn_end') ended.resolve();
        },
      },
    },
  );
  const handle = await s.spawn();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  await s.exits.exited(handle);
  const entry = (await readRecord(s.record)).find((r) => r.method === 'child');
  const pid = (entry?.params as { pid?: number } | undefined)?.pid;
  expect(pid).toBeGreaterThan(0);
  if (pid !== undefined) pids.push(pid);
  expect(events.map((e) => e.kind)).toEqual(['session']);
  await vi.advanceTimersByTimeAsync(1000);
  await ended.promise;
  expect(events.at(-1)).toMatchObject({ kind: 'turn_end', payload: { reason: 'error' } });
});

test('a group once empty is never checked or signalled again', async () => {
  const status = gate<PhaseStatus>();
  const ps = vi.fn(async () => '');
  const s = await setup(
    { turns: [{ exit: 'after_turn' }] },
    { phaseStatus: () => status.promise, deps: { ps } },
  );
  const handle = await s.spawn();
  await s.exits.exited(handle);
  await s.rt.kill(handle);
  const calls = ps.mock.calls.length;
  const kill = vi.spyOn(process, 'kill');
  await s.rt.kill(handle);
  expect(ps.mock.calls.length).toBe(calls);
  expect(kill).not.toHaveBeenCalled();
  status.resolve('done');
});

test('after the process and drive have ended the handle counts as foreign', async () => {
  let listing = '';
  const s = await setup({ turns: [{}] }, { deps: { ps: async () => listing } });
  const handle = await s.spawn();
  await s.exits.exited(handle);
  expect(await s.rt.alive(handle)).toBe(false);
  // Zeigte ps die Gruppe noch, hielte der fremde Pfad sie für lebend: Der eigene Eintrag ist weg.
  listing = `${pgidOf(handle)} ${pgidOf(handle)} 00:00\n`;
  expect(await s.rt.alive(handle)).toBe(true);
  expect(s.exits.count(handle)).toBe(1);
});

test('a throwing onExit listener does not stop the others', async () => {
  const s = await setup({ turns: [{}] });
  s.rt.onExit(() => {
    throw new Error('listener kaputt');
  });
  const seen: string[] = [];
  s.rt.onExit((h) => seen.push(h));
  const handle = await s.spawn();
  await s.exits.exited(handle);
  expect(seen).toEqual([handle]);
});

test('kill with an ignored SIGTERM sends SIGKILL to the group after graceMs', async () => {
  const asked = gate<void>();
  const s = await setup(
    { turns: [{ ignoreSigterm: true }] },
    {
      phaseStatus: () => {
        asked.resolve();
        return new Promise(() => undefined);
      },
      deps: { graceMs: 30_000 },
    },
  );
  const handle = await s.spawn();
  await asked.promise;
  const pgid = pgidOf(handle);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const kill = vi.spyOn(process, 'kill');
  await s.rt.kill(handle);
  expect(kill.mock.calls).toEqual([[-pgid, 'SIGTERM']]);
  await vi.advanceTimersByTimeAsync(29_999);
  expect(kill.mock.calls).toEqual([[-pgid, 'SIGTERM']]);
  await vi.advanceTimersByTimeAsync(1);
  await s.exits.exited(handle);
  expect(kill.mock.calls).toEqual([
    [-pgid, 'SIGTERM'],
    [-pgid, 'SIGKILL'],
  ]);
  expect(await s.rt.alive(handle)).toBe(false);
});

test('the default grace period is 30 s', async () => {
  const asked = gate<void>();
  const s = await setup(
    { turns: [{ ignoreSigterm: true }] },
    {
      phaseStatus: () => {
        asked.resolve();
        return new Promise(() => undefined);
      },
    },
  );
  const handle = await s.spawn();
  await asked.promise;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const kill = vi.spyOn(process, 'kill');
  await s.rt.kill(handle);
  await s.rt.kill(handle);
  await vi.advanceTimersByTimeAsync(29_999);
  expect(kill.mock.calls.map((c) => c[1])).toEqual(['SIGTERM', 'SIGTERM']);
  await vi.advanceTimersByTimeAsync(1);
  await s.exits.exited(handle);
  expect(kill.mock.calls.map((c) => c[1])).toEqual(['SIGTERM', 'SIGTERM', 'SIGKILL']);
});

test('drain waits for the grace period of a group ignoring SIGTERM until its SIGKILL', async () => {
  const asked = gate<void>();
  const s = await setup(
    { turns: [{ ignoreSigterm: true }] },
    {
      phaseStatus: () => {
        asked.resolve();
        return new Promise(() => undefined);
      },
      deps: { graceMs: 30_000 },
    },
  );
  const handle = await s.spawn();
  await asked.promise;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const kill = vi.spyOn(process, 'kill');
  await s.rt.kill(handle);
  let drained = false;
  const drain = s.rt.drain().then(() => {
    drained = true;
  });
  await vi.advanceTimersByTimeAsync(29_999);
  expect(drained).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await drain;
  expect(kill.mock.calls.map((c) => c[1])).toEqual(['SIGTERM', 'SIGKILL']);
  await s.exits.exited(handle);
});

test('drain ends with a group that ends on SIGTERM, without waiting out the grace period', async () => {
  const asked = gate<void>();
  const s = await setup(
    { turns: [{}] },
    {
      phaseStatus: () => {
        asked.resolve();
        return new Promise(() => undefined);
      },
      // Eine Frist, die der Test nie erreicht: `drain` muss mit dem Ende der Gruppe enden.
      deps: { graceMs: 3_600_000 },
    },
  );
  const handle = await s.spawn();
  await asked.promise;
  await s.rt.kill(handle);
  await s.exits.exited(handle);
  await s.rt.drain();
  expect(await s.rt.alive(handle)).toBe(false);
});

test('drain without a running grace period returns at once', async () => {
  const s = await setup({ turns: [] });
  await s.rt.drain();
});

/** Lebende (nicht zombifizierte) Mitglieder der Gruppe laut `ps`. */
function liveMembers(pgid: number): number[] {
  const out = execFileSync('ps', ['-A', '-o', 'pid=,pgid=,stat='], { encoding: 'utf8' });
  return out
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .filter(([, g, stat]) => Number(g) === pgid && stat !== undefined && !stat.startsWith('Z'))
    .map(([pid]) => Number(pid));
}

const DRAIN_CHILD = join(import.meta.dirname, '../../../test/helpers/acp-drain-child.ts');

test.each(['own', 'foreign'])(
  'drain keeps a real process alive until the SIGKILL of a %s group that outlives SIGTERM',
  async (mode) => {
    const dir = await tempDir();
    // Ein echter Prozess: Ob die Event-Loop leer läuft, zeigen Fake Timers nicht.
    const child = spawn(process.execPath, [DRAIN_CHILD, mode, dir], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk;
    });
    const [code] = (await once(child, 'close')) as [number | null];
    const match = /^drained (\d+)$/m.exec(stdout);
    const pgid = Number(match?.[1]);
    if (pgid > 1) groups.push(pgid);
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
    expect(match).not.toBeNull();
    expect(liveMembers(pgid)).toEqual([]);
  },
);

test("a foreign handle after a restart is alive while the dead agent's child lives, and kill ends the group", async () => {
  const dir = await tempDir();
  const child = lifeline(dir, 'child');
  // Die Gruppe einer früheren Instanz: Ihr Leiter ist tot, sein Kind lebt, keine Runtime kennt sie.
  const leader = spawn('sh', ['-c', 'exec >"$0"; sleep 3600 & echo $!', child.path], {
    detached: true,
    stdio: 'ignore',
  });
  const pgid = leader.pid as number;
  groups.push(pgid);
  const handle = `acp:${pgid}:${Date.now()}`;
  const leaderExit = once(leader, 'exit');
  await child.pid;
  await leaderExit;

  const s = await setup({ turns: [] });
  expect(await s.rt.list()).toEqual([]);
  expect(await s.rt.alive(handle)).toBe(true);
  await s.rt.kill(handle);
  await child.gone;
});

test('a foreign handle with a live agent: kill ends it', async () => {
  const status = gate<PhaseStatus>();
  const asked = gate<void>();
  const s = await setup(
    { turns: [{}] },
    {
      phaseStatus: () => {
        asked.resolve();
        return status.promise;
      },
    },
  );
  const handle = await s.spawn();
  await asked.promise;
  const other = new AcpRuntime({ ...s.deps });
  expect(await other.alive(handle)).toBe(true);
  await other.kill(handle);
  await s.exits.exited(handle);
  status.resolve('done');
});

test('a foreign handle from before the boot counts as dead and is never signalled', async () => {
  const status = gate<PhaseStatus>();
  const asked = gate<void>();
  const s = await setup(
    { turns: [{}] },
    {
      phaseStatus: () => {
        asked.resolve();
        return status.promise;
      },
    },
  );
  const handle = await s.spawn();
  await asked.promise;
  const pgid = pgidOf(handle);
  const started = Number(handle.split(':')[2]);
  const ps = vi.fn(async () => `${pgid} ${pgid} 00:00\n  4711 ${pgid} 00:00\n`);
  const other = new AcpRuntime({ ...s.deps, ps, bootTime: started + 60_000 });
  expect(await other.alive(handle)).toBe(false);
  const kill = vi.spyOn(process, 'kill');
  await other.kill(handle);
  expect(kill).not.toHaveBeenCalled();
  // Nach dem Boot und mit Mitgliedern laut ps lebt derselbe Handle.
  const fresh = new AcpRuntime({ ...s.deps, ps, bootTime: started - 60_000 });
  expect(await fresh.alive(handle)).toBe(true);
  const empty = new AcpRuntime({
    ...s.deps,
    ps: async () => '1 1 10:00\n',
    bootTime: started - 60_000,
  });
  expect(await empty.alive(handle)).toBe(false);
  status.resolve('done');
  await s.exits.exited(handle);
});

test.each([
  ['05:07', 307_000],
  ['01:02:03', 3_723_000],
  ['2-01:00:00', 2 * 86_400_000 + 3_600_000],
  ['x', undefined],
  ['1:2', 62_000],
])('parseEtime(%s)', (text, ms) => {
  expect(parseEtime(text)).toBe(ms);
});

test("a foreign handle: the group must still be the handle's (PID reuse)", async () => {
  const s = await setup({ turns: [] });
  const now = Date.parse('2026-06-01T10:00:00.000Z');
  const hourAgo = now - 3_600_000;
  const handle = `acp:4242:${hourAgo}`;
  const rt = (listing: string) =>
    new AcpRuntime({ ...s.deps, ps: async () => listing, now: () => new Date(now), bootTime: 0 });
  // Führer passt zur Startzeit (±10 s): dieselbe Gruppe.
  expect(await rt('4242 4242 01:00:05\n').alive(handle)).toBe(true);
  // Führer erst vor Kurzem gestartet: Die PID gehört einer späteren Gruppe, nie signalisieren.
  const reused = rt('4242 4242 00:05\n4243 4242 00:04\n');
  expect(await reused.alive(handle)).toBe(false);
  const kill = vi.spyOn(process, 'kill');
  await reused.kill(handle);
  expect(kill).not.toHaveBeenCalled();
  // Führer fort, Mitglieder da: die ursprüngliche Gruppe.
  expect(await rt('4711 4242 00:30\n').alive(handle)).toBe(true);
  // Unlesbares etime oder ein Führer in fremder Gruppe gilt als tot.
  expect(await rt('4242 4242 ?\n').alive(handle)).toBe(false);
  expect(await rt('4242 1 01:00:00\n4711 4242 00:30\n').alive(handle)).toBe(false);
});

test('when ps fails, kill on a foreign handle signals nothing', async () => {
  const s = await setup({ turns: [] });
  const other = new AcpRuntime({
    ...s.deps,
    ps: async () => {
      throw new Error('ps fehlt');
    },
  });
  await expect(other.alive('acp:4242:1')).rejects.toThrow('ps fehlt');
  const kill = vi.spyOn(process, 'kill');
  await other.kill('acp:4242:1');
  expect(kill).not.toHaveBeenCalled();
});

test('list names exactly the own live handles', async () => {
  const status = gate<PhaseStatus>();
  const s = await setup(
    { turns: [{}] },
    {
      phaseStatus: (spec) => (spec.run === 'run-b' ? status.promise : Promise.resolve('done')),
    },
  );
  const a = await s.spawn({ run: 'run-a' });
  const b = await s.spawn({ run: 'run-b' });
  await s.exits.exited(a);
  expect(await s.rt.list()).toEqual([b]);
  expect(await new AcpRuntime({ ...s.deps }).list()).toEqual([]);
  status.resolve('done');
  await s.exits.exited(b);
  expect(await s.rt.list()).toEqual([]);
});

test("the agent's stderr lands in <logs>/<run>.log, a protocol error ends with turn_end failed", async () => {
  const s = await setup({ turns: [{ mcp: [{ server: 'fehlt', tool: 't', args: {} }] }] });
  const handle = await s.spawn({ run: 'run-log' });
  await s.exits.exited(handle);
  expect(await readFile(join(s.logs, 'run-log.log'), 'utf8')).toContain('MCP-Server fehlt');
  expect(s.events.map((e) => [e.kind, e.status])).toEqual([
    ['session', 'succeeded'],
    ['turn_end', 'failed'],
  ]);
});

test('the env of the spec reaches the agent', async () => {
  const s = await setup({ turns: [{}] });
  const out = join(s.dir, 'env.txt');
  const script = `require('node:fs').writeFileSync(${JSON.stringify(out)}, process.env.BACKE_SLOT ?? '')`;
  const rt = new AcpRuntime({
    ...s.deps,
    harness: () => ({ command: [process.execPath, '-e', script] }),
  });
  const exits = watchExits(rt);
  const handle = await rt.spawn(s.spec({ env: { BACKE_SLOT: 'bs-w1' } }));
  groups.push(pgidOf(handle));
  await exits.exited(handle);
  expect(await readFile(out, 'utf8')).toBe('bs-w1');
});

test('the agent inherits the env of the deps, not of this process, without BACKE_*', async () => {
  vi.stubEnv('BACKE_STRAY', 'process');
  try {
    const s = await setup({ turns: [{}] });
    const out = join(s.dir, 'env.json');
    const script = `const e = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith('BACKE_') || k === 'ONLY_DEPS')); require('node:fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify(e))`;
    const rt = new AcpRuntime({
      ...s.deps,
      env: { ONLY_DEPS: 'yes', BACKE_PROJECT: 'x', BACKE_HOME: 'relative/home' },
      harness: () => ({ command: [process.execPath, '-e', script] }),
    });
    const exits = watchExits(rt);
    const handle = await rt.spawn(
      s.spec({ env: { BACKE_USER: 'bs-w1', BACKE_HOME: '/abs/home' } }),
    );
    groups.push(pgidOf(handle));
    await exits.exited(handle);
    expect(JSON.parse(await readFile(out, 'utf8'))).toEqual({
      ONLY_DEPS: 'yes',
      BACKE_USER: 'bs-w1',
      BACKE_HOME: '/abs/home',
    });
  } finally {
    vi.unstubAllEnvs();
  }
});

test('agentEnv keeps the rest of the host env', () => {
  expect(agentEnv({ PATH: '/bin', BACKE_LANG: 'de', HOME: '/h' }, { BACKE_USER: 'u' })).toEqual({
    PATH: '/bin',
    HOME: '/h',
    BACKE_USER: 'u',
  });
});

test('a command that cannot start makes spawn fail', async () => {
  const s = await setup({ turns: [] });
  const missing = join(s.dir, 'no-such-agent');
  const rt = new AcpRuntime({ ...s.deps, harness: () => ({ command: [missing] }) });
  await expect(rt.spawn(s.spec())).rejects.toThrow(missing);
  const empty = new AcpRuntime({ ...s.deps, harness: () => ({ command: [] }) });
  await expect(empty.spawn(s.spec())).rejects.toThrow('fake');
  expect(await rt.list()).toEqual([]);
});

test('unusable handles: dead, kill does nothing, no link', async () => {
  const s = await setup({ turns: [] });
  const kill = vi.spyOn(process, 'kill');
  for (const handle of ['x', 'acp:1:5', 'acp:0:5', 'acp:abc:5']) {
    expect(await s.rt.alive(handle)).toBe(false);
    await s.rt.kill(handle);
  }
  expect(kill).not.toHaveBeenCalled();
  expect(s.rt.link('acp:4242:1')).toBeUndefined();
});

test('onExit unsubscribes with its return value', async () => {
  const s = await setup({ turns: [{}] });
  const seen: string[] = [];
  const off = s.rt.onExit((h) => seen.push(h));
  off();
  const handle = await s.spawn();
  await s.exits.exited(handle);
  expect(seen).toEqual([]);
});
