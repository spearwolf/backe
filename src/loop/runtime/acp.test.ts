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
} from './acp.ts';
import type { RuntimeEvent, SpawnSpec } from './types.ts';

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
    report: (e) => events.push(e),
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

/** Anfragen an den Agenten ohne die Antwortzeilen, die der Fake zusätzlich protokolliert. */
const requests = async (record: string, method: string) =>
  (await readRecord(record)).filter((r) => r.method === method && r.result === undefined);

test('spawn startet eine eigene Gruppe und schickt initialize, session/new, set_mode und den Start-Prompt', async () => {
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
  ]);
});

test.each([
  {
    name: 'Modus nicht im Angebot, Capability fehlt',
    mode: 'plan',
    capability: false,
    addDirs: ['/extra'],
    payload: {
      mode: { id: 'plan', state: 'not_offered' },
      additional_directories: 'not_supported',
    },
  },
  {
    name: 'Modus schon aktiv',
    mode: 'auto',
    capability: true,
    addDirs: [],
    payload: { mode: { id: 'auto', state: 'active' }, additional_directories: 'none' },
  },
  {
    name: 'kein Modus konfiguriert',
    mode: undefined,
    capability: false,
    addDirs: [],
    payload: { additional_directories: 'none' },
  },
])('session-Ereignis: $name', async ({ mode, capability, addDirs, payload }) => {
  const s = await setup(
    { turns: [{}], capabilities: { additionalDirectories: capability } },
    { harness: mode === undefined ? {} : { mode } },
  );
  const handle = await s.spawn({ addDirs });
  await s.exits.exited(handle);
  const rec = await readRecord(s.record);
  const created = rec.find((r) => r.method === 'session/new')?.params as Record<string, unknown>;
  expect('additionalDirectories' in created).toBe(capability);
  expect('_meta' in created).toBe(false);
  expect(rec.some((r) => r.method === 'session/set_mode')).toBe(false);
  expect(s.events).toEqual([
    {
      run: 'run-1',
      kind: 'session',
      status: 'succeeded',
      payload: { handle, session_id: 'fake-session-1', ...payload },
    },
  ]);
});

test('bleibt die Phase running, kommt genau ein Folge-Prompt und danach turn_end failed', async () => {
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
    ['follow_up', 'succeeded', { status: 'running' }],
    ['turn_end', 'failed', { reason: 'still_running' }],
  ]);
});

test('schließt der Worker nach dem Folge-Prompt ab, gibt es kein turn_end', async () => {
  const answers: PhaseStatus[] = ['running', 'done'];
  const s = await setup({ turns: [{}, {}] }, { phaseStatus: async () => answers.shift() });
  const handle = await s.spawn();
  await s.exits.exited(handle);
  expect(await requests(s.record, 'session/prompt')).toHaveLength(2);
  expect(s.events.map((e) => e.kind)).toEqual(['session', 'follow_up']);
});

test.each<PhaseStatus | undefined>(['waiting', 'failed', 'stalled', undefined])(
  'phaseStatus %s beendet die Session ohne Folge-Prompt',
  async (status) => {
    const s = await setup({ turns: [{}, {}] }, { phaseStatus: async () => status });
    const handle = await s.spawn();
    await s.exits.exited(handle);
    expect(await requests(s.record, 'session/prompt')).toHaveLength(1);
    expect(s.events.map((e) => e.kind)).toEqual(['session']);
  },
);

test('Permission-Anfragen entscheidet die Allowlist, eine Ablehnung wird gemeldet', async () => {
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

test('ein werfendes report hält die Session nicht auf', async () => {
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

test('session/update setzt activity auf now()', async () => {
  let clock = new Date('2026-11-29T10:00:00Z');
  const asked = gate<void>();
  const status = gate<PhaseStatus>();
  const s = await setup(
    { turns: [{ updates: 2 }] },
    {
      deps: { now: () => clock },
      phaseStatus: async () => {
        asked.resolve();
        return status.promise;
      },
    },
  );
  const handle = await s.spawn();
  expect(s.rt.activity(handle)).toBeUndefined();
  clock = new Date('2026-11-29T10:05:00Z');
  await asked.promise;
  expect(s.rt.activity(handle)).toEqual(new Date('2026-11-29T10:05:00Z'));
  expect(s.rt.activity('acp:12345:1')).toBeUndefined();
  status.resolve('done');
  await s.exits.exited(handle);
});

test('stirbt der Agent mitten im Turn, meldet onExit ihn und die Gruppe samt Kind endet', async () => {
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

test('endet der Agent nach dem Turn von selbst, geht seine Gruppe samt Kind mit', async () => {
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

test('erbt ein Kind stdout, endet die Session trotzdem: Gruppe beendet, turn_end failed', async () => {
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

test('hält ein Nachfahre außerhalb der Gruppe stdout offen, schließt die Runtime die Leitung nach der Frist', async () => {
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

test('eine einmal leere Gruppe wird nie wieder geprüft oder signalisiert', async () => {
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

test('nach Prozessende und Ende von drive gilt der Handle als fremd', async () => {
  let listing = '';
  const s = await setup({ turns: [{}] }, { deps: { ps: async () => listing } });
  const handle = await s.spawn();
  await s.exits.exited(handle);
  expect(await s.rt.alive(handle)).toBe(false);
  // Zeigte ps die Gruppe noch, hielte der fremde Pfad sie für lebend: Der eigene Eintrag ist weg.
  listing = `${pgidOf(handle)} ${pgidOf(handle)} 00:00\n`;
  expect(await s.rt.alive(handle)).toBe(true);
  expect(s.rt.activity(handle)).toBeUndefined();
  expect(s.exits.count(handle)).toBe(1);
});

test('ein werfender onExit-Listener hält die übrigen nicht auf', async () => {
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

test('kill mit ignoriertem SIGTERM schickt nach graceMs SIGKILL an die Gruppe', async () => {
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

test('Standardfrist ist 30 s', async () => {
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

test('fremder Handle nach Neustart: lebt das Kind des toten Agenten noch, ist er lebendig und kill beendet die Gruppe', async () => {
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
  expect(s.rt.activity(handle)).toBeUndefined();
  await s.rt.kill(handle);
  await child.gone;
});

test('fremder Handle mit lebendem Agenten: kill beendet ihn', async () => {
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

test('fremder Handle von vor dem Boot gilt als tot und wird nie signalisiert', async () => {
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

test('fremder Handle: die Gruppe muss noch die des Handles sein (PID-Wiederverwendung)', async () => {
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

test('scheitert ps, signalisiert kill auf einen fremden Handle nichts', async () => {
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

test('list nennt genau die eigenen, lebenden Handles', async () => {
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

test('stderr des Agenten landet in <logs>/<run>.log, ein Protokollfehler endet mit turn_end failed', async () => {
  const s = await setup({ turns: [{ mcp: [{ server: 'fehlt', tool: 't', args: {} }] }] });
  const handle = await s.spawn({ run: 'run-log' });
  await s.exits.exited(handle);
  expect(await readFile(join(s.logs, 'run-log.log'), 'utf8')).toContain('MCP-Server fehlt');
  expect(s.events.map((e) => [e.kind, e.status])).toEqual([
    ['session', 'succeeded'],
    ['turn_end', 'failed'],
  ]);
});

test('Env aus der Spec erreicht den Agenten', async () => {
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

test('geerbte BACKE_*-Variablen erreichen den Agenten nicht, die der Spec schon', async () => {
  vi.stubEnv('BACKE_PROJECT', 'x');
  vi.stubEnv('BACKE_HOME', 'relative/home');
  try {
    const s = await setup({ turns: [{}] });
    const out = join(s.dir, 'env.json');
    const script = `const e = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith('BACKE_'))); require('node:fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify(e))`;
    const rt = new AcpRuntime({
      ...s.deps,
      harness: () => ({ command: [process.execPath, '-e', script] }),
    });
    const exits = watchExits(rt);
    const handle = await rt.spawn(
      s.spec({ env: { BACKE_USER: 'bs-w1', BACKE_HOME: '/abs/home' } }),
    );
    groups.push(pgidOf(handle));
    await exits.exited(handle);
    expect(JSON.parse(await readFile(out, 'utf8'))).toEqual({
      BACKE_USER: 'bs-w1',
      BACKE_HOME: '/abs/home',
    });
  } finally {
    vi.unstubAllEnvs();
  }
});

test('agentEnv behält die übrige Env des Hosts', () => {
  expect(agentEnv({ PATH: '/bin', BACKE_LANG: 'de', HOME: '/h' }, { BACKE_USER: 'u' })).toEqual({
    PATH: '/bin',
    HOME: '/h',
    BACKE_USER: 'u',
  });
});

test('ein nicht startbares Kommando lässt spawn scheitern', async () => {
  const s = await setup({ turns: [] });
  const missing = join(s.dir, 'no-such-agent');
  const rt = new AcpRuntime({ ...s.deps, harness: () => ({ command: [missing] }) });
  await expect(rt.spawn(s.spec())).rejects.toThrow(missing);
  const empty = new AcpRuntime({ ...s.deps, harness: () => ({ command: [] }) });
  await expect(empty.spawn(s.spec())).rejects.toThrow('fake');
  expect(await rt.list()).toEqual([]);
});

test('unbrauchbare Handles: tot, kill tut nichts, kein Link', async () => {
  const s = await setup({ turns: [] });
  const kill = vi.spyOn(process, 'kill');
  for (const handle of ['x', 'acp:1:5', 'acp:0:5', 'acp:abc:5']) {
    expect(await s.rt.alive(handle)).toBe(false);
    await s.rt.kill(handle);
  }
  expect(kill).not.toHaveBeenCalled();
  expect(s.rt.link('acp:4242:1')).toBeUndefined();
});

test('onExit meldet sich mit dem Rückgabewert wieder ab', async () => {
  const s = await setup({ turns: [{}] });
  const seen: string[] = [];
  const off = s.rt.onExit((h) => seen.push(h));
  off();
  const handle = await s.spawn();
  await s.exits.exited(handle);
  expect(seen).toEqual([]);
});
