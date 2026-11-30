/**
 * Skriptgesteuerter ACP-Agent als echter Kindprozess. Aufruf: `node fake-acp-agent.ts <script.json>
 * <record.ndjson>`. Spricht dieselben Formen wie der Claude-Code-Adapter (`backstube.md §3.23`);
 * jede eingehende Nachricht und jede eigene Anfrage landet samt Ergebnis als eine JSON-Zeile im
 * Record, davor ein `start` mit Nummer und PID des Prozesses. Nur erasable TypeScript-Syntax,
 * damit Node die Datei direkt ausführt.
 */
import { spawn } from 'node:child_process';
import { appendFileSync, closeSync, openSync, readFileSync, writeSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { RpcPeer } from '../../src/loop/runtime/jsonrpc.ts';
import type { FakeScript, FakeTurn } from './acp.ts';

const [scriptFile, recordFile] = process.argv.slice(2) as [string, string];
const script = JSON.parse(readFileSync(scriptFile, 'utf8')) as FakeScript;

const record = (method: string, params: unknown, result?: unknown): void => {
  appendFileSync(
    recordFile,
    `${JSON.stringify({ method, params, ...(result === undefined ? {} : { result }) })}\n`,
  );
};

/** Der wievielte Start mit diesem Record: die Zahl der `start`-Einträge darin. */
function startNumber(): number {
  let text: string;
  try {
    text = readFileSync(recordFile, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
  return text
    .split('\n')
    .filter((line) => line !== '' && (JSON.parse(line) as { method?: unknown }).method === 'start')
    .length;
}

const started = startNumber();
record('start', { n: started, pid: process.pid });
const turns: FakeTurn[] = script.sessions?.[started] ?? script.turns;

type McpServerSpec = {
  name: string;
  command: string;
  args?: string[];
  env?: { name: string; value: string }[];
};

const peer = new RpcPeer(process.stdin, process.stdout);
let mcpServers: McpServerSpec[] = [];
let turn = 0;
let stubborn = false;

/** Registriert einen Request-Handler, der Params und Ergebnis protokolliert. */
const handle = (method: string, fn: (params: never) => unknown): void => {
  peer.onRequest(method, async (params) => {
    const result = await fn(params as never);
    record(method, params, result);
    return result;
  });
};

handle('initialize', () => ({
  protocolVersion: 1,
  agentCapabilities: {
    loadSession: false,
    promptCapabilities: {},
    mcpCapabilities: {},
    sessionCapabilities: script.capabilities?.additionalDirectories
      ? { additionalDirectories: {} }
      : {},
  },
}));

handle('session/new', (params: { mcpServers?: McpServerSpec[] }) => {
  mcpServers = params.mcpServers ?? [];
  return {
    sessionId: 'fake-session-1',
    modes: {
      currentModeId: 'auto',
      availableModes: [
        { id: 'default', name: 'Manual' },
        { id: 'auto', name: 'Auto' },
      ],
    },
  };
});

handle('session/set_mode', () => ({}));

peer.onNotification('session/cancel', (params) => record('session/cancel', params));

// Mithören für alles, was kein Handler protokolliert: unbekannte Notifications und Requests,
// die der Peer mit -32601 beantwortet.
const handledRequests = new Set([
  'initialize',
  'session/new',
  'session/set_mode',
  'session/prompt',
]);
let tap = '';
process.stdin.on('data', (chunk: Buffer | string) => {
  tap += chunk.toString();
  for (let i = tap.indexOf('\n'); i >= 0; i = tap.indexOf('\n')) {
    const line = tap.slice(0, i);
    tap = tap.slice(i + 1);
    let m: { id?: unknown; method?: unknown; params?: unknown };
    try {
      m = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof m !== 'object' || m === null || typeof m.method !== 'string') continue;
    if (m.id === undefined || m.id === null) {
      if (m.method !== 'session/cancel') record(m.method, m.params);
    } else if (!handledRequests.has(m.method)) {
      record(m.method, m.params, { error: { code: -32601 } });
    }
  }
});

const options = [
  { optionId: 'allow-once', name: 'Yes', kind: 'allow_once' },
  { optionId: 'allow-with-updates', name: 'Yes, always', kind: 'allow_always' },
  { optionId: 'reject', name: 'No', kind: 'reject_once' },
];

async function callMcp(call: NonNullable<FakeTurn['mcp']>[number]) {
  const spec = mcpServers.find((s) => s.name === call.server);
  if (!spec) throw new Error(`MCP-Server ${call.server} fehlt in session/new`);
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  for (const e of spec.env ?? []) env[e.name] = e.value;
  const transport = new StdioClientTransport({
    command: spec.command,
    args: spec.args ?? [],
    env,
    stderr: 'ignore',
  });
  const client = new Client({ name: 'fake-acp-agent', version: '0.0.0' });
  await client.connect(transport);
  try {
    const result = await client.callTool({ name: call.tool, arguments: call.args as never });
    record('mcp/call', { server: call.server, tool: call.tool, args: call.args }, result);
  } finally {
    await client.close();
  }
}

peer.onRequest('session/prompt', async (raw) => {
  try {
    return await runPrompt(raw);
  } catch (error) {
    // Sonst wäre ein Fehler im Fake nur ein nacktes -32603 ohne Spur.
    const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
    process.stderr.write(`fake-acp-agent: ${message}\n`);
    record('error', { method: 'session/prompt', message });
    throw error;
  }
});

async function runPrompt(raw: unknown): Promise<unknown> {
  const params = raw as { sessionId: string };
  // Vor jeder Aktion protokolliert: `mid_turn` beendet den Prozess, bevor eine Antwort existiert.
  record('session/prompt', params);
  const t: FakeTurn = turns[turn] ?? {};
  const callNo = turn++;
  const { sessionId } = params;
  if (t.ignoreSigterm) {
    process.on('SIGTERM', () => undefined);
    // Auch das Ende von stdin beendet ihn nicht mehr; ohne offene Leitung hielte ihn sonst nichts.
    stubborn = true;
    setInterval(() => undefined, 1 << 30);
  }
  for (let i = 0; i < (t.updates ?? 0); i++) {
    peer.notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `chunk ${callNo}.${i}` },
      },
    });
  }
  if (t.child === 'sleep-stubborn') {
    // Ein ignoriertes Signal bleibt über `exec` ignoriert: `sleep` übersteht das `SIGTERM`. Mit
    // `childLifeline` schreibt die Shell ihre PID erst nach dem `trap` hinein und schließt sie.
    const script = 'trap "" TERM; [ -n "$0" ] && echo $$ >"$0"; exec sleep 3600';
    const child = spawn('sh', ['-c', script, t.childLifeline ?? ''], { stdio: 'ignore' });
    child.unref();
    record('child', { pid: child.pid });
  } else if (t.child !== undefined && t.child !== 'none') {
    const out = t.childLifeline === undefined ? 'ignore' : openSync(t.childLifeline, 'w');
    // `sleep` hält die Lebenslinie als stdout; die anderen erben stdout des Fake und halten sie
    // als stderr.
    const child = spawn('sleep', ['3600'], {
      stdio: t.child === 'sleep' ? ['ignore', out, 'ignore'] : ['ignore', 'inherit', out],
      detached: t.child === 'sleep-escape',
    });
    child.unref();
    if (typeof out === 'number') {
      writeSync(out, `${child.pid}\n`);
      closeSync(out);
    }
    record('child', { pid: child.pid });
  }
  for (const [i, p] of (t.permissions ?? []).entries()) {
    const request = {
      sessionId,
      toolCall: {
        toolCallId: `tool-${callNo}-${i}`,
        name: p.name ?? (p.kind === 'execute' ? 'Bash' : 'Write'),
        kind: p.kind,
        title: p.title ?? p.name ?? p.kind,
        rawInput: p.rawInput ?? {},
        locations: (p.locations ?? []).map((path) => ({ path })),
        status: 'pending',
        ...(p.mcpServer === undefined
          ? {}
          : { _meta: { claudeCode: { mcpServer: { name: p.mcpServer } } } }),
      },
      options,
    };
    const answer = await peer.request('session/request_permission', request);
    record('session/request_permission', request, answer);
  }
  for (const call of t.mcp ?? []) await callMcp(call);
  if (t.exit === 'mid_turn') process.exit(0);
  if (t.exit === 'after_turn') setImmediate(() => process.exit(0));
  const result = { stopReason: t.stopReason ?? 'end_turn' };
  record('session/prompt', params, result);
  return result;
}

// Schließt der Client die Leitung, endet der Agent; sonst hielte ihn nichts am Leben.
void peer.closed.then(() => {
  if (!stubborn) process.exit(0);
});
