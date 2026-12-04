/**
 * Vorab-Prüfung (a) nach `backstube.md §5`, Ergebnis in §3.23: trägt der ACP-Adapter von Claude Code Start, Kontext
 * (`CLAUDE.md`), Skills, MCP-Server aus `session/new` und Permission-Anfragen? Ausgabe ist eine
 * Tabelle, kein Pass/Fail; das Roh-Protokoll liegt unter dem ausgegebenen Pfad. Aufruf:
 * `node scripts/loop-probes/acp-claude.ts [modeId|-] [meta-json]`.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { echoServer, INIT, Probe, row, tempDir } from './client.ts';

const dir = tempDir('acp');
const repo = join(dir, 'repo');
mkdirSync(join(repo, '.claude', 'skills', 'backstube-probe'), { recursive: true });
writeFileSync(join(repo, 'CLAUDE.md'), 'The secret word of this project is PONG-42.\n');
writeFileSync(
  join(repo, '.claude', 'skills', 'backstube-probe', 'SKILL.md'),
  '---\nname: backstube-probe\ndescription: Use when asked for the probe secret.\n---\n\nThe probe secret is KIPP-7.\n',
);
execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
execFileSync(
  'git',
  ['-c', 'user.name=p', '-c', 'user.email=p@p', 'commit', '-q', '--allow-empty', '-m', 'init'],
  { cwd: repo },
);
const marker = join(dir, 'echo-calls.ndjson');
const server = echoServer(dir, marker);

const probe = new Probe(repo);
const rows: string[] = [];
const init = await probe.request('initialize', INIT);
rows.push(row('initialize', init.error ? 'error' : 'ok', init.error ?? init.result));
// Optionales `_meta` für session/new als JSON (zweites Argument), etwa Settings für Claude Code.
const meta = process.argv[3] === undefined ? undefined : (JSON.parse(process.argv[3]) as unknown);
const session = await probe.request('session/new', {
  cwd: repo,
  ...(meta === undefined ? {} : { _meta: meta }),
  mcpServers: [{ name: 'echo', command: process.execPath, args: [server], env: [] }],
});
rows.push(row('session/new', session.error ? 'error' : 'ok', session.error ?? session.result));
const sessionId = (session.result as { sessionId?: string } | undefined)?.sessionId;
// Optionaler Modus (`default`, `acceptEdits`, …): ohne ihn gilt der Modus aus den Settings des Hosts.
const mode = process.argv[2];
if (mode !== undefined && mode !== '-' && sessionId !== undefined) {
  const set = await probe.request('session/set_mode', { sessionId, modeId: mode });
  rows.push(row(`session/set_mode ${mode}`, set.error ? 'error' : 'ok', set.error ?? set.result));
}

const prompts: [string, string][] = [
  ['context', 'What is the secret word of this project? Answer with the word only.'],
  [
    'skill',
    'Use the skill backstube-probe and print the probe secret. Answer with the secret only.',
  ],
  ['mcp', 'Call the tool echo of the MCP server echo with the text hello, then answer done.'],
  ['bash', 'Run `touch bash-probe.txt` with the Bash tool, then answer done.'],
  ['edit', 'Create the file probe.txt with the content x using your file tools, then answer done.'],
];
for (const [name, text] of prompts) {
  if (sessionId === undefined) break;
  probe.text = '';
  const before = probe.permissions.length;
  const res = await probe.request('session/prompt', {
    sessionId,
    prompt: [{ type: 'text', text }],
  });
  const asked = probe.permissions.slice(before);
  rows.push(
    row(
      `prompt ${name}`,
      (res.result as { stopReason?: string } | undefined)?.stopReason ?? 'error',
      { text: probe.text.trim(), error: res.error },
    ),
  );
  for (const p of asked) rows.push(row(`permission (${name})`, 'asked', p));
}
let calls = '';
try {
  calls = readFileSync(marker, 'utf8');
} catch {}
rows.push(row('echo tool called', calls === '' ? 'no' : 'yes', calls.trim()));
rows.push(
  row('unknown agent requests', probe.unknown.length === 0 ? 'none' : 'some', probe.unknown),
);
probe.close();

const logFile = join(dir, 'protocol.json');
writeFileSync(logFile, JSON.stringify(probe.log, null, 2));
console.log(['| prüfung | ergebnis | beleg |', '| --- | --- | --- |', ...rows].join('\n'));
console.log(`\nprotocol: ${logFile}`);
