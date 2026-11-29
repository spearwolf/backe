/**
 * Skriptgesteuerter ACP-Agent als echter Kindprozess. Aufruf: `node fake-acp-agent.ts <script.json>
 * <record.ndjson>`. Spricht dieselben Formen wie der Claude-Code-Adapter (`backstube.md §3.23`);
 * jede eingehende Nachricht und jede eigene Anfrage landet samt Ergebnis als eine JSON-Zeile im
 * Record. Nur erasable TypeScript-Syntax, damit Node die Datei direkt ausführt.
 */
import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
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

type McpServerSpec = {
  name: string;
  command: string;
  args?: string[];
  env?: { name: string; value: string }[];
};

const peer = new RpcPeer(process.stdin, process.stdout);
let mcpServers: McpServerSpec[] = [];
let turn = 0;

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
  const params = raw as { sessionId: string };
  // Vor jeder Aktion protokolliert: `mid_turn` beendet den Prozess, bevor eine Antwort existiert.
  record('session/prompt', params);
  const t: FakeTurn = script.turns[turn] ?? {};
  const callNo = turn++;
  const { sessionId } = params;
  if (t.ignoreSigterm) process.on('SIGTERM', () => undefined);
  for (let i = 0; i < (t.updates ?? 0); i++) {
    peer.notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `chunk ${callNo}.${i}` },
      },
    });
  }
  if (t.child === 'sleep') {
    const child = spawn('sleep', ['3600'], { stdio: 'ignore' });
    child.unref();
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
});

// Schließt der Client die Leitung, endet der Agent; sonst hielte ihn nichts am Leben.
void peer.closed.then(() => process.exit(0));
