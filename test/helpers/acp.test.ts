import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RpcPeer } from '../../src/loop/runtime/jsonrpc.ts';
import { type FakeScript, fakeAgentCommand, readRecord } from './acp.ts';
import { tempDir } from './backlog.ts';

const spawned: ChildProcess[] = [];
const extraPids: number[] = [];

afterEach(() => {
  for (const child of spawned.splice(0)) {
    if (child.pid !== undefined) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // Gruppe schon leer.
      }
    }
  }
  for (const pid of extraPids.splice(0)) {
    if (pid <= 0) continue; // `kill(0)` träfe die eigene Prozessgruppe.
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // schon tot
    }
  }
});

type Started = {
  peer: RpcPeer;
  child: ChildProcess & { stdin: NonNullable<ChildProcess['stdin']> };
  exited: Promise<number | null>;
  /** Alles, was der Fake auf stderr schrieb; erst nach `exited` vollständig. */
  stderr: () => string;
  dir: string;
  record: string;
};

/** Startet den Fake; mit `dir` teilen sich mehrere Starts Skript und Record. */
async function start(script: FakeScript, dir?: string): Promise<Started> {
  dir ??= await tempDir();
  const { command, record } = fakeAgentCommand(script, dir);
  const [bin, ...args] = command as [string, ...string[]];
  const child = spawn(bin, args, { detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
  spawned.push(child);
  const exited = new Promise<number | null>((resolve) => {
    child.once('close', (code) => resolve(code));
  });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });
  const peer = new RpcPeer(child.stdout, child.stdin);
  return { peer, child, exited, stderr: () => stderr, dir, record };
}

const init = (peer: RpcPeer) =>
  peer.request<Record<string, unknown>>('initialize', { protocolVersion: 1 });
const newSession = (peer: RpcPeer, extra: object = {}) =>
  peer.request<{ sessionId: string; modes: unknown }>('session/new', {
    cwd: '/w',
    mcpServers: [],
    ...extra,
  });

test('initialize und session/new liefern die Formen des echten Adapters', async () => {
  const { peer, child, exited, record } = await start({
    turns: [],
    capabilities: { additionalDirectories: true },
  });
  const res = await init(peer);
  expect(res).toEqual({
    protocolVersion: 1,
    agentCapabilities: {
      loadSession: false,
      promptCapabilities: {},
      mcpCapabilities: {},
      sessionCapabilities: { additionalDirectories: {} },
    },
  });
  const s = await newSession(peer, { _meta: { x: 1 }, additionalDirectories: ['/a'] });
  expect(typeof s.sessionId).toBe('string');
  expect(s.modes).toEqual({
    currentModeId: 'auto',
    availableModes: [
      { id: 'default', name: 'Manual' },
      { id: 'auto', name: 'Auto' },
    ],
  });
  expect(
    await peer.request('session/set_mode', { sessionId: s.sessionId, modeId: 'default' }),
  ).toEqual({});
  await expect(peer.request('nope', {})).rejects.toMatchObject({ code: -32601 });
  peer.notify('custom/ping', { n: 1 });
  child.stdin.end();
  await exited;
  const rec = await readRecord(record);
  expect(rec.find((r) => r.method === 'session/new')?.params).toMatchObject({
    _meta: { x: 1 },
    additionalDirectories: ['/a'],
    cwd: '/w',
  });
  expect(rec.find((r) => r.method === 'nope')?.result).toMatchObject({ error: { code: -32601 } });
  expect(rec.find((r) => r.method === 'custom/ping')?.params).toEqual({ n: 1 });
  expect(rec.find((r) => r.method === 'session/set_mode')?.params).toMatchObject({
    modeId: 'default',
  });
});

test('ohne additionalDirectories fehlt die Capability', async () => {
  const { peer, child, exited } = await start({ turns: [] });
  const res = (await init(peer)) as { agentCapabilities: { sessionCapabilities: object } };
  expect(res.agentCapabilities.sessionCapabilities).toEqual({});
  child.stdin.end();
  await exited;
});

test('ein Turn mit Updates und zwei Permissions protokolliert die Antworten und endet mit stopReason', async () => {
  const { peer, child, exited, record } = await start({
    turns: [
      {
        updates: 2,
        permissions: [
          {
            kind: 'execute',
            name: 'Bash',
            rawInput: { command: 'ls' },
            title: 'ls',
            locations: ['/w/x'],
          },
          { kind: 'other', name: 'mcp__echo__echo', mcpServer: 'echo' },
        ],
      },
      { stopReason: 'cancelled' },
    ],
  });
  await init(peer);
  const { sessionId } = await newSession(peer);
  const asked: { toolCall: Record<string, unknown>; options: { optionId: string }[] }[] = [];
  const updates: unknown[] = [];
  peer.onNotification('session/update', (p) => updates.push(p));
  let n = 0;
  peer.onRequest('session/request_permission', async (p) => {
    asked.push(p as never);
    return { outcome: { outcome: 'selected', optionId: n++ === 0 ? 'allow-once' : 'reject' } };
  });
  const r1 = await peer.request('session/prompt', {
    sessionId,
    prompt: [{ type: 'text', text: 'hi' }],
  });
  expect(r1).toEqual({ stopReason: 'end_turn' });
  expect(updates).toHaveLength(2);
  expect(updates[0]).toMatchObject({
    sessionId,
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text' } },
  });
  expect(asked).toHaveLength(2);
  expect(asked[0]?.toolCall).toMatchObject({
    name: 'Bash',
    kind: 'execute',
    title: 'ls',
    rawInput: { command: 'ls' },
    locations: [{ path: '/w/x' }],
    status: 'pending',
  });
  expect(asked[0]?.options.map((o) => o.optionId)).toEqual([
    'allow-once',
    'allow-with-updates',
    'reject',
  ]);
  expect(asked[1]?.toolCall).toMatchObject({
    _meta: { claudeCode: { mcpServer: { name: 'echo' } } },
  });
  expect(await peer.request('session/prompt', { sessionId, prompt: [] })).toEqual({
    stopReason: 'cancelled',
  });
  // Kein dritter Turn im Skript: end_turn ohne Aktion.
  expect(await peer.request('session/prompt', { sessionId, prompt: [] })).toEqual({
    stopReason: 'end_turn',
  });
  child.stdin.end();
  await exited;
  const perms = (await readRecord(record)).filter((r) => r.method === 'session/request_permission');
  expect(perms.map((p) => p.result)).toEqual([
    { outcome: { outcome: 'selected', optionId: 'allow-once' } },
    { outcome: { outcome: 'selected', optionId: 'reject' } },
  ]);
});

test('mcp verbindet den Server aus session/new und ruft das Tool', async () => {
  const { peer, child, exited, record, dir } = await start({
    turns: [{ mcp: [{ server: 'echo', tool: 'echo', args: { text: 'hallo' } }] }],
  });
  const server = join(dir, 'echo-server.mjs');
  writeFileSync(
    server,
    `import { createInterface } from 'node:readline';
const out = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
createInterface({ input: process.stdin }).on('line', (l) => {
  const m = JSON.parse(l);
  if (m.method === 'initialize') out({ id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'echo', version: '0' } } });
  else if (m.method === 'tools/list') out({ id: m.id, result: { tools: [{ name: 'echo', description: 'Echo', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }] } });
  else if (m.method === 'tools/call') out({ id: m.id, result: { content: [{ type: 'text', text: 'echo: ' + m.params.arguments.text + ' ' + process.env.MARK }] } });
  else if (m.id !== undefined) out({ id: m.id, result: {} });
});
`,
  );
  await init(peer);
  const { sessionId } = await newSession(peer, {
    mcpServers: [
      {
        name: 'echo',
        command: process.execPath,
        args: [server],
        env: [{ name: 'MARK', value: 'm1' }],
      },
    ],
  });
  expect(await peer.request('session/prompt', { sessionId, prompt: [] })).toEqual({
    stopReason: 'end_turn',
  });
  child.stdin.end();
  await exited;
  const call = (await readRecord(record)).find((r) => r.method === 'mcp/call');
  expect(call?.params).toEqual({ server: 'echo', tool: 'echo', args: { text: 'hallo' } });
  expect(JSON.stringify(call?.result)).toContain('echo: hallo m1');
});

test('sessions: der n-te Start liest sessions[n], ohne Eintrag gelten turns; start steht im Record', async () => {
  const dir = await tempDir();
  const script: FakeScript = {
    turns: [{ stopReason: 'cancelled' }],
    sessions: [[{ exit: 'mid_turn' }], [{ stopReason: 'end_turn' }]],
  };
  const answers: unknown[] = [];
  for (let n = 0; n < 3; n++) {
    const { peer, child, exited } = await start(script, dir);
    await init(peer);
    const { sessionId } = await newSession(peer);
    answers.push(
      await peer.request('session/prompt', { sessionId, prompt: [] }).catch(() => 'died'),
    );
    child.stdin.end();
    await exited;
  }
  expect(answers).toEqual(['died', { stopReason: 'end_turn' }, { stopReason: 'cancelled' }]);
  const starts = (await readRecord(join(dir, 'record.ndjson'))).filter((r) => r.method === 'start');
  expect(starts.map((r) => (r.params as { n: number }).n)).toEqual([0, 1, 2]);
  expect(starts.every((r) => Number.isInteger((r.params as { pid: number }).pid))).toBe(true);
});

test("child: 'sleep' startet sleep in der Gruppe des Fake und schreibt die PID", async () => {
  const { peer, child, exited, record } = await start({ turns: [{ child: 'sleep' }] });
  await init(peer);
  const { sessionId } = await newSession(peer);
  await peer.request('session/prompt', { sessionId, prompt: [] });
  const entry = (await readRecord(record)).find((r) => r.method === 'child');
  const pid = (entry?.params as { pid: number } | undefined)?.pid;
  expect(pid).toBeGreaterThan(0);
  if (pid !== undefined && pid > 0) extraPids.push(pid);
  expect(pid).not.toBe(child.pid);
  child.stdin.end();
  await exited;
});

test("exit: 'mid_turn' beendet den Prozess vor der Antwort", async () => {
  const { peer, exited } = await start({ turns: [{ updates: 1, exit: 'mid_turn' }] });
  await init(peer);
  const { sessionId } = await newSession(peer);
  await expect(peer.request('session/prompt', { sessionId, prompt: [] })).rejects.toMatchObject({
    code: -32000,
  });
  expect(await exited).toBe(0);
});

test("exit: 'after_turn' antwortet und beendet dann den Prozess", async () => {
  const { peer, exited } = await start({ turns: [{ exit: 'after_turn' }] });
  await init(peer);
  const { sessionId } = await newSession(peer);
  expect(await peer.request('session/prompt', { sessionId, prompt: [] })).toEqual({
    stopReason: 'end_turn',
  });
  expect(await exited).toBe(0);
});

test('ignoreSigterm überlebt SIGTERM; SIGKILL beendet', async () => {
  const { peer, child, exited } = await start({ turns: [{ ignoreSigterm: true }] });
  await init(peer);
  const { sessionId } = await newSession(peer);
  await peer.request('session/prompt', { sessionId, prompt: [] });
  child.kill('SIGTERM');
  // Der Fake lebt noch, wenn er auf eine weitere Anfrage antwortet.
  expect(await peer.request('session/set_mode', { sessionId, modeId: 'default' })).toEqual({});
  child.kill('SIGKILL');
  expect(await exited).toBeNull();
});

test('ein Fehler im Turn steht im Record und auf stderr-Pfad, die Anfrage scheitert', async () => {
  const { peer, child, exited, record, stderr } = await start({
    turns: [{ mcp: [{ server: 'fehlt', tool: 't', args: {} }] }],
  });
  await init(peer);
  const { sessionId } = await newSession(peer);
  await expect(peer.request('session/prompt', { sessionId, prompt: [] })).rejects.toMatchObject({
    code: -32603,
  });
  child.stdin.end();
  await exited;
  const err = (await readRecord(record)).find((r) => r.method === 'error');
  expect(JSON.stringify(err?.params)).toContain('fehlt');
  expect(stderr()).toContain('MCP-Server fehlt');
});

/** Ein Git-Repo mit einem Commit (`f.txt`); `git` läuft mit fester Test-Identität. */
async function repoWithCommit(): Promise<{ dir: string; g: (...args: string[]) => string }> {
  const dir = await tempDir();
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'T',
    GIT_AUTHOR_EMAIL: 't@example.invalid',
    GIT_COMMITTER_NAME: 'T',
    GIT_COMMITTER_EMAIL: 't@example.invalid',
  };
  const g = (...args: string[]) =>
    execFileSync('git', args, { cwd: dir, env, encoding: 'utf8' }).trim();
  g('init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'f.txt'), 'base\n');
  g('add', 'f.txt');
  g('commit', '-q', '-m', 'init');
  return { dir, g };
}

/** Ein Turn gegen einen frischen Fake mit `cwd`; liefert den Record nach dem Ende. */
async function turnIn(cwd: string, script: FakeScript, text = 'go') {
  const { peer, child, exited, record } = await start(script);
  await init(peer);
  const { sessionId } = await newSession(peer, { cwd });
  const answer = await peer.request('session/prompt', {
    sessionId,
    prompt: [{ type: 'text', text }],
  });
  child.stdin.end();
  await exited;
  return { answer, rec: await readRecord(record) };
}

test('git: schreibt die Dateien im cwd, committet mit fester Identität und protokolliert die Spitzen', async () => {
  const { dir, g } = await repoWithCommit();
  const head = g('rev-parse', 'HEAD');
  writeFileSync(join(dir, 'untracked.txt'), 'bleibt\n');
  const { answer, rec } = await turnIn(dir, {
    turns: [{ git: { files: { 'f.txt': 'neu\n', 'sub/g.txt': 'g\n' }, message: 'Change' } }],
  });
  expect(answer).toEqual({ stopReason: 'end_turn' });
  const commit = g('rev-parse', 'HEAD');
  expect(g('log', '-1', '--format=%s|%an|%ae|%cn', commit)).toBe(
    'Change|fake-acp-agent|fake@example.invalid|fake-acp-agent',
  );
  expect(g('show', '--name-only', '--format=', commit).split('\n').sort()).toEqual([
    'f.txt',
    'sub/g.txt',
  ]);
  // Nur die genannten Dateien gehen in den Commit.
  expect(g('status', '--short')).toBe('?? untracked.txt');
  expect(rec.find((r) => r.method === 'git')?.params).toEqual({ cwd: dir, head, commit });
});

test('git: mit offenem Merge schließt der Commit ihn ab, abortMerge bricht ihn vorher ab', async () => {
  for (const abortMerge of [false, true]) {
    const { dir, g } = await repoWithCommit();
    g('checkout', '-q', '-b', 'side');
    writeFileSync(join(dir, 'f.txt'), 'side\n');
    g('commit', '-q', '-am', 'side');
    g('checkout', '-q', 'main');
    writeFileSync(join(dir, 'f.txt'), 'main\n');
    g('commit', '-q', '-am', 'main');
    const side = g('rev-parse', 'side');
    const main = g('rev-parse', 'main');
    expect(() => g('merge', '-q', 'side')).toThrow();
    await turnIn(dir, {
      turns: [{ git: { files: { 'f.txt': 'beide\n' }, message: 'Resolve', abortMerge } }],
    });
    const parents = g('log', '-1', '--format=%P').split(' ');
    expect(parents).toEqual(abortMerge ? [main] : [main, side]);
    expect(g('show', 'HEAD:f.txt')).toBe('beide');
  }
});

test('prompts: Schlüssel aus Issue und Phase im Prompt, je Wiederholung der nächste Eintrag, sonst turns', async () => {
  const dir = await tempDir();
  const script: FakeScript = {
    turns: [{ stopReason: 'cancelled' }],
    prompts: {
      'bck-a build': [[{ updates: 1 }]],
      'bck-a review': [[{ updates: 2 }], [{ updates: 3 }]],
    },
  };
  const text = (issue: string, phase: string) =>
    `Backstube worker. Issue \`${issue}\`, workflow \`direct\`, mode \`worktree\`, phase \`${phase}\`, next phase none.`;
  const counts: unknown[] = [];
  for (const [issue, phase] of [
    ['bck-a', 'review'],
    ['bck-a', 'build'],
    ['bck-b', 'build'],
    ['bck-a', 'review'],
    ['bck-a', 'review'],
  ] as const) {
    const { peer, child, exited } = await start(script, dir);
    await init(peer);
    const { sessionId } = await newSession(peer);
    let n = 0;
    peer.onNotification('session/update', () => {
      n += 1;
    });
    const answer = await peer.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: text(issue, phase) }],
    });
    counts.push([n, answer]);
    child.stdin.end();
    await exited;
  }
  const end = { stopReason: 'end_turn' };
  expect(counts).toEqual([
    [2, end],
    [1, end],
    [0, { stopReason: 'cancelled' }],
    [3, end],
    [0, { stopReason: 'cancelled' }],
  ]);
});
