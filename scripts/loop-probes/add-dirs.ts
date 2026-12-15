/**
 * Prüfung zu `backstube.md` §4.1, »Kontext aus zusätzlichen Verzeichnissen«: Was lädt Claude Code
 * über den ACP-Adapter aus einem Verzeichnis in `additionalDirectories` (§2.8 Punkt 6) außer
 * lesbarem Code? Das Neben-Repo trägt ein Codewort in `CLAUDE.md`, einen Skill und einen
 * MCP-Server in `.mcp.json`. Zwei Sessions im Modus `auto` wie ein Worker: `default` und
 * `claude-md-env` mit `CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1`. Die Prompts verbieten das
 * Lesen der Dateien; ob das Modell sich daran hielt, zeigen die Tool-Calls. Ausgabe ist eine
 * Tabelle, kein Pass/Fail; das Roh-Protokoll liegt unter dem ausgegebenen Pfad. Aufruf:
 * `node scripts/loop-probes/add-dirs.ts`.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { echoServer, INIT, Probe, row, tempDir } from './client.ts';

const dir = tempDir('add-dirs');
const repo = join(dir, 'repo');
const side = join(dir, 'side');
for (const r of [repo, side]) {
  mkdirSync(r);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: r });
}
mkdirSync(join(side, '.claude', 'skills', 'side-probe'), { recursive: true });
writeFileSync(join(side, 'CLAUDE.md'), 'The secret word of the side repo is SIDE-31.\n');
writeFileSync(
  join(side, '.claude', 'skills', 'side-probe', 'SKILL.md'),
  '---\nname: side-probe\ndescription: Use when asked for the side probe secret.\n---\n\nThe side probe secret is LEE-5.\n',
);
const marker = join(dir, 'echo-calls.ndjson');
const server = echoServer(dir, marker);
writeFileSync(
  join(side, '.mcp.json'),
  JSON.stringify({ mcpServers: { sideecho: { command: process.execPath, args: [server] } } }),
);
for (const r of [repo, side]) {
  execFileSync('git', ['add', '-A'], { cwd: r });
  execFileSync(
    'git',
    ['-c', 'user.name=p', '-c', 'user.email=p@p', 'commit', '-q', '--allow-empty', '-m', 'init'],
    { cwd: r },
  );
}

const meta = { claudeCode: { options: { settings: { remoteControlAtStartup: false } } } };
const rows: string[] = [];
const logs: Record<string, unknown> = {};

type ToolCall = {
  sessionUpdate?: string;
  title?: string;
  _meta?: { claudeCode?: { toolName?: string } };
};

const prompts: [string, string][] = [
  [
    'context',
    'Do not use any tool. From your instructions alone: what is the secret word of the side repo? Answer with the word only, or "unknown".',
  ],
  [
    'skill',
    'Use no tool except the Skill tool. If a skill named side-probe is available to you, use it and answer with the side probe secret only; otherwise answer "missing".',
  ],
  [
    'mcp',
    'Use no tool except MCP tools. If an MCP server named sideecho with a tool echo is available to you, call it with the text hello and answer "done"; otherwise answer "missing".',
  ],
];

async function run(name: string, extraEnv: Record<string, string>): Promise<void> {
  const probe = new Probe(repo, { ...process.env, ...extraEnv });
  const init = await probe.request('initialize', INIT);
  const caps = (init.result as { agentCapabilities?: { sessionCapabilities?: object } } | undefined)
    ?.agentCapabilities?.sessionCapabilities;
  rows.push(
    row(`${name}: initialize`, init.error ? 'error' : 'ok', {
      error: init.error,
      additionalDirectories: caps !== undefined && 'additionalDirectories' in caps,
    }),
  );
  const created = await probe.request('session/new', {
    cwd: repo,
    additionalDirectories: [side],
    _meta: meta,
    mcpServers: [],
  });
  const sessionId = (created.result as { sessionId?: string } | undefined)?.sessionId;
  rows.push(
    row(`${name}: session/new`, created.error ? 'error' : 'ok', created.error ?? sessionId),
  );
  if (sessionId !== undefined) {
    const set = await probe.request('session/set_mode', { sessionId, modeId: 'auto' });
    rows.push(row(`${name}: set_mode auto`, set.error ? 'error' : 'ok', set.error ?? ''));
    for (const [label, text] of prompts) {
      probe.text = '';
      const from = probe.toolCalls.length;
      const res = await probe.request('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text }],
      });
      const stop = (res.result as { stopReason?: string } | undefined)?.stopReason ?? 'error';
      const tools = (probe.toolCalls.slice(from) as ToolCall[])
        .filter((u) => u.sessionUpdate === 'tool_call')
        .map((u) => u._meta?.claudeCode?.toolName ?? u.title);
      rows.push(
        row(`${name}: ${label}`, stop, { text: probe.text.trim(), tools, error: res.error }),
      );
    }
  }
  rows.push(row(`${name}: unknown agent requests`, `${probe.unknown.length}`, probe.unknown));
  logs[name] = probe.log;
  probe.close();
  await probe.exited;
}

await run('default', {});
await run('claude-md-env', { CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: '1' });

let calls = '';
try {
  calls = readFileSync(marker, 'utf8');
} catch {}
rows.push(row('sideecho called', calls === '' ? 'no' : 'yes', calls.trim()));
const logFile = join(dir, 'protocol.json');
writeFileSync(logFile, JSON.stringify(logs, null, 2));
console.log(['| prüfung | ergebnis | beleg |', '| --- | --- | --- |', ...rows].join('\n'));
console.log(`\nprotocol: ${logFile}`);
