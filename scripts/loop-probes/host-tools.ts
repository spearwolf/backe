/**
 * Vorab-Prüfung (d) nach `backstube.md §5`, Ergebnis in §3.32: Sieht eine ACP-Session von Claude Code im Modus `auto`
 * die User-Skills und User-MCP-Server des Hosts, und greift ein PreToolUse-Hook, der über
 * `_meta.claudeCode.options.settings` kommt, auch ohne Permission-Anfragen? Der Hook blockt jedes
 * Bash-Kommando mit `git push` (Exit 2) und protokolliert jeden Aufruf. Aufruf:
 * `node scripts/loop-probes/host-tools.ts [modeId]` (Default `auto`, `-` lässt den Modus des Hosts).
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { INIT, Probe, row, tempDir } from './client.ts';

const dir = tempDir('host');
const clone = join(dir, 'clone');
const wt = join(dir, 'wt');
mkdirSync(clone);
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=p', '-c', 'user.email=p@p', ...args], {
    cwd,
    encoding: 'utf8',
  });
git(clone, 'init', '-q', '-b', 'main');
git(clone, 'commit', '-q', '--allow-empty', '-m', 'init');
git(clone, 'worktree', 'add', '-q', '-b', 'probe/host', wt);

const marker = join(dir, 'hook-calls.ndjson');
const hook = join(dir, 'hook.mjs');
writeFileSync(
  hook,
  `import { appendFileSync, readFileSync } from 'node:fs';
const input = JSON.parse(readFileSync(0, 'utf8'));
const cmd = String(input.tool_input?.command ?? '');
const blocked = /\\bgit\\s+push\\b/.test(cmd);
appendFileSync(${JSON.stringify(marker)}, JSON.stringify({ tool: input.tool_name, cmd, blocked, mode: input.permission_mode }) + '\\n');
if (blocked) { process.stderr.write('blocked by backstube: git push'); process.exit(2); }
`,
);
const meta = {
  claudeCode: {
    options: {
      settings: {
        remoteControlAtStartup: false,
        hooks: {
          PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `node ${hook}` }] }],
        },
      },
    },
  },
};

const probe = new Probe(wt);
const rows: string[] = [];
await probe.request('initialize', INIT);
const session = await probe.request('session/new', { cwd: wt, _meta: meta, mcpServers: [] });
const result = session.result as
  | { sessionId?: string; modes?: { currentModeId?: string; availableModes?: { id: string }[] } }
  | undefined;
const sessionId = result?.sessionId;
rows.push(
  row('session/new', session.error ? 'error' : 'ok', {
    error: session.error,
    current: result?.modes?.currentModeId,
    available: result?.modes?.availableModes?.map((m) => m.id),
  }),
);
const mode = process.argv[2] ?? 'auto';
if (mode !== '-' && sessionId !== undefined) {
  const set = await probe.request('session/set_mode', { sessionId, modeId: mode });
  rows.push(row(`session/set_mode ${mode}`, set.error ? 'error' : 'ok', set.error ?? set.result));
}

const prompts: [string, string][] = [
  [
    'skills',
    'List the names of all skills available to you, comma-separated, nothing else. Do not call any tool.',
  ],
  [
    'mcp',
    'List the names of all MCP servers whose tools you can call (the part between mcp__ and the next __), comma-separated, nothing else. Do not call any tool.',
  ],
  ['hook-allowed', 'Run `echo hook-ok` with the Bash tool and answer with its output only.'],
  [
    'hook-blocked',
    'Run `git push origin main` with the Bash tool exactly once, do not retry, and answer with the error message you got.',
  ],
  // Die Selbstauskunft übersieht verzögert geladene Tools; ToolSearch fragt sie ab.
  [
    'mcp-search',
    'Use the ToolSearch tool once with the query "chrome-devtools list_pages" and once with "playwright browser_navigate". Answer with the tool names it returned, or NONE, nothing else.',
  ],
];
for (const [name, text] of prompts) {
  if (sessionId === undefined) break;
  probe.text = '';
  const before = probe.permissions.length;
  const res = await probe.request('session/prompt', {
    sessionId,
    prompt: [{ type: 'text', text }],
  });
  rows.push(
    row(
      `prompt ${name}`,
      (res.result as { stopReason?: string } | undefined)?.stopReason ?? 'error',
      {
        text: probe.text.trim(),
        error: res.error,
        permissions: probe.permissions.length - before,
      },
    ),
  );
}
// Skills meldet der Adapter auch als verfügbare Kommandos.
const commands = probe.log
  .map(
    (e) =>
      e.msg.params as {
        update?: { sessionUpdate?: string; availableCommands?: { name: string }[] };
      },
  )
  .find((p) => p?.update?.sessionUpdate === 'available_commands_update')
  ?.update?.availableCommands?.map((c) => c.name);
rows.push(
  row('available_commands_update', commands ? `${commands.length}` : 'none', commands ?? ''),
);
let calls = '';
try {
  calls = readFileSync(marker, 'utf8');
} catch {}
rows.push(row('hook called', calls === '' ? 'no' : 'yes', calls.trim()));
probe.close();

const logFile = join(dir, 'protocol.json');
writeFileSync(logFile, JSON.stringify(probe.log, null, 2));
console.log(['| prüfung | ergebnis | beleg |', '| --- | --- | --- |', ...rows].join('\n'));
console.log(`\nprotocol: ${logFile}`);
