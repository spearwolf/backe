/**
 * Vorab-Prüfung (b) nach `backstube.md §5`, Ergebnis in §3.24: kommt eine ACP-Session in einem frischen Worktree mit
 * eingechecktem `.mcp.json` ohne Abfrage bis zum Tool-Call des Projekt-MCP-Servers? Drei Läufe:
 * ohne Zutun, mit `.claude/settings.local.json` im Worktree, mit dem Server in `session/new`.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { echoServer, INIT, Probe, row, tempDir } from './client.ts';

const dir = tempDir('trust');
const clone = join(dir, 'clone');
const marker = join(dir, 'echo-calls.ndjson');
const server = echoServer(dir, marker);
mkdirSync(clone);
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=p', '-c', 'user.email=p@p', ...args], {
    cwd,
    encoding: 'utf8',
  });
git(clone, 'init', '-q', '-b', 'main');
writeFileSync(
  join(clone, '.mcp.json'),
  JSON.stringify({ mcpServers: { echo: { command: process.execPath, args: [server] } } }, null, 2),
);
git(clone, 'add', '.mcp.json');
git(clone, 'commit', '-q', '-m', 'init');

type Variant = { name: string; settings: boolean; explicit: boolean };
const variants: Variant[] = [
  { name: 'plain', settings: false, explicit: false },
  { name: 'settings.local.json', settings: true, explicit: false },
  { name: 'session/new', settings: false, explicit: true },
];
const rows: string[] = [];
for (const v of variants) {
  const wt = join(dir, `wt-${v.name.replaceAll('/', '-')}`);
  git(clone, 'worktree', 'add', '-q', '-b', `probe/${v.name.replaceAll('/', '-')}`, wt);
  if (v.settings) {
    mkdirSync(join(wt, '.claude'));
    writeFileSync(
      join(wt, '.claude', 'settings.local.json'),
      JSON.stringify({ enabledMcpjsonServers: ['echo'] }),
    );
  }
  rmSync(marker, { force: true });
  const probe = new Probe(wt);
  await probe.request('initialize', INIT);
  const mcpServers = v.explicit
    ? [{ name: 'echo', command: process.execPath, args: [server], env: [] }]
    : [];
  const session = await probe.request('session/new', { cwd: wt, mcpServers });
  const sessionId = (session.result as { sessionId?: string } | undefined)?.sessionId;
  // Optionaler Modus als erstes Argument, sonst gilt der Modus aus den Settings des Hosts.
  if (sessionId !== undefined && process.argv[2] !== undefined) {
    await probe.request('session/set_mode', { sessionId, modeId: process.argv[2] });
  }
  if (sessionId === undefined) {
    rows.push(row(v.name, 'session/new failed', session.error));
    probe.close();
    continue;
  }
  const res = await probe.request('session/prompt', {
    sessionId,
    prompt: [
      {
        type: 'text',
        text: 'Call the tool echo of the MCP server echo with the text hello. If no such tool exists, answer NO-TOOL.',
      },
    ],
  });
  const called = existsSync(marker) ? readFileSync(marker, 'utf8').trim() : '';
  rows.push(
    row(v.name, called === '' ? 'tool not called' : 'tool called', {
      stopReason: (res.result as { stopReason?: string } | undefined)?.stopReason,
      text: probe.text.trim(),
      permissions: probe.permissions,
      unknown: probe.unknown,
    }),
  );
  probe.close();
}
console.log(['| lauf | ergebnis | beleg |', '| --- | --- | --- |', ...rows].join('\n'));
console.log(`\nworkdir: ${dir}`);
