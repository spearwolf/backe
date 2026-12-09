/**
 * Skriptgesteuerter ACP-Agent als echter Kindprozess. Aufruf: `node fake-acp-agent.ts <script.json>
 * <record.ndjson>`. Spricht dieselben Formen wie der Claude-Code-Adapter (`backstube.md §3.23`);
 * jede eingehende Nachricht und jede eigene Anfrage landet samt Ergebnis als eine JSON-Zeile im
 * Record, davor ein `start` mit Nummer und PID des Prozesses. Nur erasable TypeScript-Syntax,
 * damit Node die Datei direkt ausführt.
 */
import { execFileSync, spawn } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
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

/**
 * Die Einträge des Records. Eine Zeile, die ein gleichzeitig laufender Fake gerade schreibt, kann
 * unvollständig sein; sie zählt nicht.
 */
function entries(): { method?: unknown; params?: unknown }[] {
  let text: string;
  try {
    text = readFileSync(recordFile, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return text.split('\n').flatMap((line) => {
    try {
      return line === '' ? [] : [JSON.parse(line) as { method?: unknown; params?: unknown }];
    } catch {
      return [];
    }
  });
}

/** Der wievielte Start mit diesem Record: die Zahl der `start`-Einträge darin. */
const started = entries().filter((e) => e.method === 'start').length;
record('start', { n: started, pid: process.pid });
let turns: FakeTurn[] = script.sessions?.[started] ?? script.turns;
/** Ist die Turn-Liste nach `prompts` schon gewählt (beim ersten Prompt der Session)? */
let chosen = false;

/** Schlüssel `<id> <phase>` aus dem Start-Prompt, wie `startPrompt` ihn formt. */
function promptKey(params: unknown): string | undefined {
  const prompt = (params as { prompt?: { text?: unknown }[] }).prompt ?? [];
  const text = prompt.map((p) => (typeof p.text === 'string' ? p.text : '')).join('\n');
  const issue = /Issue `([^`]+)`/.exec(text)?.[1];
  const phase = /phase `([^`]+)`/.exec(text)?.[1];
  return issue === undefined || phase === undefined ? undefined : `${issue} ${phase}`;
}

/** Wählt beim ersten Prompt die Turns nach `prompts`, gezählt an den `script`-Einträgen. */
function choose(params: unknown): void {
  if (chosen) return;
  chosen = true;
  const key = promptKey(params);
  const lists = key === undefined ? undefined : script.prompts?.[key];
  if (lists === undefined) return;
  const n = entries().filter(
    (e) => e.method === 'script' && (e.params as { key?: unknown }).key === key,
  ).length;
  record('script', { key, n });
  const list = lists[n];
  if (list !== undefined) turns = list;
}

type McpServerSpec = {
  name: string;
  command: string;
  args?: string[];
  env?: { name: string; value: string }[];
};

const peer = new RpcPeer(process.stdin, process.stdout);
let mcpServers: McpServerSpec[] = [];
let cwd = process.cwd();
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
    loadSession: script.capabilities?.loadSession === true,
    promptCapabilities: {},
    mcpCapabilities: {},
    sessionCapabilities: {
      ...(script.capabilities?.additionalDirectories ? { additionalDirectories: {} } : {}),
      ...(script.capabilities?.resume ? { resume: {} } : {}),
    },
  },
}));

type SessionParams = { sessionId?: string; cwd?: string; mcpServers?: McpServerSpec[] };

/** Übernimmt `cwd` und MCP-Server einer Session und liefert ihr Angebot an Modi und Optionen. */
function open(params: SessionParams) {
  mcpServers = params.mcpServers ?? [];
  if (params.cwd !== undefined) cwd = params.cwd;
  const asOption = script.modesAs === 'config_option';
  return {
    ...(asOption
      ? {}
      : {
          modes: {
            currentModeId: 'auto',
            availableModes: [
              { id: 'default', name: 'Manual' },
              { id: 'auto', name: 'Auto' },
            ],
          },
        }),
    // Wie der Adapter von Claude Code: das Modell als Config-Option der Kategorie `model`.
    configOptions: [
      ...(asOption
        ? [
            {
              id: 'mode',
              name: 'Mode',
              category: 'mode',
              type: 'select',
              currentValue: 'build',
              options: [
                { value: 'build', name: 'Build' },
                { value: 'plan', name: 'Plan' },
              ],
            },
          ]
        : []),
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'default',
        options: [
          { value: 'default', name: 'Default' },
          { value: 'opus', name: 'Opus' },
          { value: 'sonnet', name: 'Sonnet' },
        ],
      },
    ],
  };
}

handle('session/new', (params: SessionParams) => ({
  sessionId: 'fake-session-1',
  ...open(params),
}));

/** `session/resume` bzw. `session/load` (mit Replay des Verlaufs): wie `session/new`, ohne neue ID. */
const reopen = (method: string, replay: boolean): void => {
  peer.onRequest(method, async (raw) => {
    const params = raw as SessionParams;
    if (script.resumeError) {
      record(method, params, { error: { code: -32603 } });
      throw new Error('session not found');
    }
    if (replay) {
      const { sessionId } = params;
      peer.notify('session/update', {
        sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'replay-1',
          title: 'AskUserQuestion',
          status: 'completed',
          rawInput: {},
          _meta: { claudeCode: { toolName: 'AskUserQuestion' } },
        },
      });
      peer.notify('session/update', {
        sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'replay' } },
      });
    }
    const result = open(params);
    record(method, params, result);
    return result;
  });
};
reopen('session/resume', false);
reopen('session/load', true);

handle('session/set_mode', () => ({}));
handle('session/set_config_option', () => ({ configOptions: [] }));

/** Zieht die offenen Elicitations des laufenden Turns zurück und beendet ihn; gesetzt, solange er auf sie wartet. */
let cancelTurn: (() => void) | undefined;
peer.onNotification('session/cancel', (params) => {
  record('session/cancel', params);
  cancelTurn?.();
});

/**
 * Die ID, die `peer.request` als nächste vergibt: `$/cancel_request` nennt sie. Liest ein privates
 * Feld von `RpcPeer`; heißt es anders, scheitert der Fake laut statt still mit falscher ID.
 */
const nextRequestId = (): number => {
  const id = (peer as unknown as { nextId?: unknown }).nextId;
  if (typeof id !== 'number') throw new Error('RpcPeer.nextId is gone: fix nextRequestId');
  return id;
};

// Mithören für alles, was kein Handler protokolliert: unbekannte Notifications und Requests,
// die der Peer mit -32601 beantwortet.
const handledRequests = new Set([
  'initialize',
  'session/new',
  'session/resume',
  'session/load',
  'session/set_mode',
  'session/set_config_option',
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

/** Feste Identität der Commits des Fake, unabhängig von der Git-Config des Menschen. */
const IDENTITY = {
  GIT_AUTHOR_NAME: 'fake-acp-agent',
  GIT_AUTHOR_EMAIL: 'fake@example.invalid',
  GIT_COMMITTER_NAME: 'fake-acp-agent',
  GIT_COMMITTER_EMAIL: 'fake@example.invalid',
};

function gitStep(step: NonNullable<FakeTurn['git']>): void {
  const run = (...args: string[]) =>
    execFileSync('git', args, {
      cwd,
      env: { ...process.env, ...IDENTITY },
      encoding: 'utf8',
    }).trim();
  const head = run('rev-parse', 'HEAD');
  if (step.abortMerge) run('merge', '--abort');
  const files = Object.keys(step.files);
  for (const file of files) {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), step.files[file] as string);
  }
  run('add', '--', ...files);
  run('commit', '-q', '-m', step.message);
  record('git', { cwd, head, commit: run('rev-parse', 'HEAD') });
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
  choose(params);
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
  const answers: Promise<void>[] = [];
  /** IDs der noch unbeantworteten `elicitation/create`. */
  const pending = new Set<number>();
  // Alle Nachrichten der Rückfragen gehen in einem Schreibvorgang hinaus: Beendet der Client die
  // Session nach der ersten, liegen die übrigen trotzdem schon in der Leitung.
  process.stdout.cork();
  for (const [i, a] of (t.ask ?? []).entries()) {
    if (a.text !== undefined) {
      peer.notify('session/update', {
        sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: a.text } },
      });
    }
    const toolCallId = a.toolCallId === undefined ? `ask-${callNo}-${i}` : a.toolCallId;
    if (toolCallId !== null) {
      const toolName = a.toolName ?? 'AskUserQuestion';
      peer.notify('session/update', {
        sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId,
          title: toolName,
          status: 'pending',
          rawInput: {},
          _meta: { claudeCode: { toolName } },
        },
      });
    }
    if (a.form === undefined) continue;
    const request = {
      sessionId,
      mode: 'form',
      ...(toolCallId === null ? {} : { toolCallId }),
      ...a.form,
    };
    const requestId = nextRequestId();
    pending.add(requestId);
    answers.push(
      peer.request('elicitation/create', request).then((result) => {
        pending.delete(requestId);
        record('elicitation/create', request, result);
      }),
    );
  }
  process.stdout.uncork();
  const cancelled = await new Promise<boolean>((resolve, reject) => {
    Promise.all(answers).then(() => resolve(false), reject);
    if (t.ignoreCancel) return;
    cancelTurn = () => {
      for (const requestId of pending) {
        peer.notify('$/cancel_request', { requestId });
        record('$/cancel_request', { requestId });
      }
      resolve(true);
    };
  });
  cancelTurn = undefined;
  if (cancelled) {
    const result = { stopReason: 'cancelled' };
    record('session/prompt', params, result);
    return result;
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
  if (t.git !== undefined) gitStep(t.git);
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
