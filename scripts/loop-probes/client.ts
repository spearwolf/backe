/**
 * Minimaler ACP-Client für die Vorab-Prüfungen nach `backstube.md §5`: NDJSON-JSON-RPC über stdio,
 * jede Permission-Anfrage wird protokolliert und mit `allow_once` beantwortet, eine Anfrage mit
 * Eintrag in `handlers` von diesem, jede andere Anfrage des Agents mit -32601. Bewusst ohne Import aus `src/`, damit die Prüfung vor der Runtime läuft.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

export const ADAPTER = [
  'npm',
  'exec',
  '--yes',
  '--package',
  '@agentclientprotocol/claude-agent-acp@0.113.0',
  '--',
  // `npx` vererbt `npm_config_package`; ein `npx` eines MCP-Servers fände sonst sein Paket nicht.
  'env',
  '-u',
  'npm_config_package',
  'claude-agent-acp',
];

type Msg = { id?: number; method?: string; params?: unknown; result?: unknown; error?: unknown };
export type Event = { at: string; dir: 'in' | 'out'; msg: Msg };

export class Probe {
  readonly log: Event[] = [];
  readonly permissions: unknown[] = [];
  readonly unknown: string[] = [];
  /** Tool-Calls und ihre Updates aus `session/update`, in Ankunftsreihenfolge. */
  readonly toolCalls: unknown[] = [];
  /** Antworten auf Anfragen des Agents je Methode; ein Promise, das nie erfüllt wird, lässt sie offen. */
  readonly handlers = new Map<string, (params: unknown) => Promise<unknown>>();
  /** Erfüllt mit dem Exit-Code, sobald der Agent-Prozess endet. */
  readonly exited: Promise<number | null>;
  text = '';
  private next = 1;
  private pending = new Map<number, (m: Msg) => void>();
  private child: ChildProcess;

  constructor(
    cwd: string,
    env: NodeJS.ProcessEnv = process.env,
    command: readonly string[] = ADAPTER,
  ) {
    this.child = spawn(command[0] as string, command.slice(1), {
      cwd,
      env,
      detached: true,
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    this.exited = new Promise((resolve) => {
      this.child.on('exit', (code) => {
        // Offene Anfragen enden mit dem Prozess, statt auf ihren Timeout zu warten.
        for (const [id, done] of this.pending) done({ id, error: { code: 'exit' } });
        this.pending.clear();
        resolve(code);
      });
    });
    const rl = createInterface({
      input: this.child.stdout as NodeJS.ReadableStream,
      crlfDelay: Number.POSITIVE_INFINITY,
    });
    rl.on('line', (line) => {
      let msg: Msg;
      try {
        msg = JSON.parse(line) as Msg;
      } catch {
        return;
      }
      this.log.push({ at: new Date().toISOString(), dir: 'in', msg });
      if (msg.method === undefined && msg.id !== undefined) this.pending.get(msg.id)?.(msg);
      else if (msg.method === 'session/update') {
        const u = (
          msg.params as { update?: { sessionUpdate?: string; content?: { text?: string } } }
        ).update;
        if (u?.sessionUpdate === 'agent_message_chunk') this.text += u.content?.text ?? '';
        if (u?.sessionUpdate === 'tool_call' || u?.sessionUpdate === 'tool_call_update') {
          this.toolCalls.push(u);
        }
      } else if (msg.method === 'session/request_permission' && msg.id !== undefined) {
        this.permissions.push(msg.params);
        const options = (msg.params as { options: { optionId: string; kind: string }[] }).options;
        const pick = options.find((o) => o.kind === 'allow_once');
        this.send({
          id: msg.id,
          result: {
            outcome: pick
              ? { outcome: 'selected', optionId: pick.optionId }
              : { outcome: 'cancelled' },
          },
        });
      } else if (
        msg.id !== undefined &&
        msg.method !== undefined &&
        this.handlers.has(msg.method)
      ) {
        const id = msg.id;
        void this.handlers
          .get(msg.method)?.(msg.params)
          .then((result) => this.send({ id, result }));
      } else if (msg.id !== undefined && msg.method !== undefined) {
        this.unknown.push(msg.method);
        this.send({ id: msg.id, error: { code: -32601, message: 'method not found' } });
      }
    });
  }

  private send(msg: Msg): void {
    this.log.push({ at: new Date().toISOString(), dir: 'out', msg });
    this.child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
  }

  notify(method: string, params: unknown): void {
    this.send({ method, params });
  }

  request(method: string, params: unknown, timeoutMs = 240_000): Promise<Msg> {
    const id = this.next++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ id, error: { code: 'timeout' } }), timeoutMs);
      this.pending.set(id, (m) => {
        clearTimeout(timer);
        resolve(m);
      });
      this.send({ id, method, params });
    });
  }

  close(): void {
    if (this.child.pid !== undefined) {
      try {
        process.kill(-this.child.pid, 'SIGTERM');
      } catch {}
    }
  }
}

export const INIT = {
  protocolVersion: 1,
  clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  clientInfo: { name: 'backe-probe', version: '0' },
};

/** Ein stdio-MCP-Server mit Tool `echo`; jeder Aufruf hängt eine Zeile an `marker` an. */
export function echoServer(dir: string, marker: string): string {
  const file = join(dir, 'echo-server.mjs');
  writeFileSync(
    file,
    `import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
const out = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
createInterface({ input: process.stdin }).on('line', (l) => {
  const m = JSON.parse(l);
  if (m.method === 'initialize') out({ id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'echo', version: '0' } } });
  else if (m.method === 'tools/list') out({ id: m.id, result: { tools: [{ name: 'echo', description: 'Echo the text back', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }] } });
  else if (m.method === 'tools/call') { appendFileSync(${JSON.stringify(marker)}, JSON.stringify(m.params) + '\\n'); out({ id: m.id, result: { content: [{ type: 'text', text: 'echo: ' + m.params.arguments.text }] } }); }
  else if (m.id !== undefined) out({ id: m.id, result: {} });
});
`,
  );
  return file;
}

export function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `backe-probe-${prefix}-`));
}

export function row(check: string, result: string, evidence: unknown): string {
  const e = typeof evidence === 'string' ? evidence : JSON.stringify(evidence);
  return `| ${check} | ${result} | ${e.replaceAll('|', '\\|').slice(0, 400)} |`;
}
