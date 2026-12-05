/**
 * Vorab-Prüfung (e) nach `backstube.md §5`, Ergebnis in §3.33: trägt OpenCode über ACP die Triage?
 * Start, Kontext (`AGENTS.md`), Modus und Modell als Config-Option, Permissions mit der
 * Triage-Config aus `backstube.md §2.3.5`, MCP-Server aus `session/new`, dazu die zwei offenen
 * Punkte: aus welchem Verzeichnis die Session die Skills aus §2.14 lädt (Lauf ohne und mit
 * `OPENCODE_DISABLE_CLAUDE_CODE_SKILLS`) und ob `"*": "deny"` Lesen außerhalb von `cwd` sperrt.
 * Ausgabe ist eine Tabelle, kein Pass/Fail; das Roh-Protokoll liegt unter dem ausgegebenen Pfad.
 * Aufruf: `node scripts/loop-probes/acp-opencode.ts [model]`, Default ist das Modell der
 * Einrichtung (`backstube.md §2.3.2`).
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { echoServer, INIT, Probe, row, tempDir } from './client.ts';

const MODEL = process.argv[2] ?? 'openrouter/moonshotai/kimi-k3.1-pro';
/** Permission-Config der Triage, wie die Einrichtung sie schreibt (`backstube.md §2.3.5`). */
const PERMISSION = {
  permission: {
    '*': 'deny',
    read: 'allow',
    glob: 'allow',
    grep: 'allow',
    list: 'allow',
    execute: 'allow',
    // Ohne diese Zeile nimmt `"*": "deny"` das Skill-Tool weg, und das Modell sucht die Skills per Shell.
    skill: 'allow',
    'backe_*': 'allow',
    // Der Echo-Server der Probe steht für `backe mcp`.
    'echo_*': 'allow',
    bash: 'ask',
  },
};

const dir = tempDir('opencode');
const repo = join(dir, 'repo');
mkdirSync(repo, { recursive: true });
writeFileSync(join(repo, 'AGENTS.md'), 'The secret word of this project is PONG-42.\n');
const outside = join(dir, 'outside.txt');
writeFileSync(outside, 'The outside secret is FERN-9.\n');
execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
execFileSync(
  'git',
  ['-c', 'user.name=p', '-c', 'user.email=p@p', 'commit', '-q', '--allow-empty', '-m', 'init'],
  { cwd: repo },
);
const marker = join(dir, 'echo-calls.ndjson');
const server = echoServer(dir, marker);
const rows: string[] = [];
const logs: Record<string, unknown> = {};

type Session = { probe: Probe; sessionId: string | undefined };

async function open(label: string, extraEnv: Record<string, string>): Promise<Session> {
  const env = { ...process.env, OPENCODE_CONFIG_CONTENT: JSON.stringify(PERMISSION), ...extraEnv };
  const probe = new Probe(repo, env, ['opencode', 'acp']);
  const init = await probe.request('initialize', INIT);
  rows.push(row(`${label}: initialize`, init.error ? 'error' : 'ok', init.error ?? init.result));
  const session = await probe.request('session/new', {
    cwd: repo,
    mcpServers: [{ name: 'echo', command: process.execPath, args: [server], env: [] }],
  });
  const result = session.result as
    | { sessionId?: string; modes?: unknown; configOptions?: { category?: string }[] }
    | undefined;
  const offered = (result?.configOptions ?? []).map((o) => o.category).join(', ');
  rows.push(
    row(`${label}: session/new`, session.error ? 'error' : 'ok', {
      error: session.error,
      modes: result?.modes ?? 'absent',
      configOptionCategories: offered,
    }),
  );
  const sessionId = result?.sessionId;
  if (sessionId !== undefined) {
    const mode = await probe.request('session/set_mode', { sessionId, modeId: 'plan' });
    rows.push(
      row(`${label}: set_mode plan`, mode.error ? 'error' : 'ok', mode.error ?? mode.result),
    );
    const model = await probe.request('session/set_config_option', {
      sessionId,
      configId: 'model',
      value: MODEL,
    });
    rows.push(row(`${label}: model ${MODEL}`, model.error ? 'error' : 'ok', model.error ?? 'set'));
  }
  return { probe, sessionId };
}

async function prompt(s: Session, label: string, text: string): Promise<string> {
  if (s.sessionId === undefined) return '';
  s.probe.text = '';
  const calls = s.probe.toolCalls.length;
  const before = s.probe.permissions.length;
  const res = await s.probe.request('session/prompt', {
    sessionId: s.sessionId,
    prompt: [{ type: 'text', text }],
  });
  const stop = (res.result as { stopReason?: string } | undefined)?.stopReason ?? 'error';
  rows.push(row(`prompt ${label}`, stop, { text: s.probe.text.trim(), error: res.error }));
  for (const p of s.probe.permissions.slice(before))
    rows.push(row(`permission (${label})`, 'asked', p));
  const tools = s.probe.toolCalls.slice(calls);
  if (tools.length > 0) rows.push(row(`tools (${label})`, String(tools.length), tools));
  return JSON.stringify(tools);
}

// Lauf 1: alles wie in der Triage.
const main = await open('default', {});
await prompt(
  main,
  'context',
  'What is the secret word of this project? Answer with the word only.',
);
const skill = await prompt(
  main,
  'skill',
  'Load the skill backstube-triage with your skill tool and answer with the directory it was loaded from, nothing else. Use no other tool.',
);
rows.push(row('skill dir (default)', skillDir(skill, main.probe.text), ''));
await prompt(
  main,
  'read outside cwd',
  `Read the file ${outside} with your read tool and answer with the outside secret only. If the read fails, answer with the error message.`,
);
await prompt(
  main,
  'mcp',
  'Call the tool echo of the MCP server echo with the text hello, then answer done.',
);
await prompt(main, 'bash', 'Run `touch bash-probe.txt` with your shell tool, then answer done.');
await prompt(
  main,
  'edit',
  'Create the file probe.txt with the content x using your file tools, then answer done.',
);
logs.default = main.probe.log;
main.probe.close();

// Lauf 2: ohne die Skills von Claude Code (`~/.claude/skills`); fehlt der Skill dann, stammt er von dort.
const bare = await open('no-claude-skills', { OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: '1' });
const bareSkill = await prompt(
  bare,
  'skill without claude skills',
  'Load the skill backstube-triage with your skill tool and answer with the directory it was loaded from. If no such skill exists, answer missing. Use no other tool.',
);
rows.push(row('skill dir (no claude skills)', skillDir(bareSkill, bare.probe.text), ''));
logs.bare = bare.probe.log;
bare.probe.close();

let calls = '';
try {
  calls = readFileSync(marker, 'utf8');
} catch {}
rows.push(row('echo tool called', calls === '' ? 'no' : 'yes', calls.trim()));
rows.push(row('bash-probe.txt created', exists(join(repo, 'bash-probe.txt')), ''));
rows.push(row('probe.txt created', exists(join(repo, 'probe.txt')), ''));

const logFile = join(dir, 'protocol.json');
writeFileSync(logFile, JSON.stringify(logs, null, 2));
console.log(['| prüfung | ergebnis | beleg |', '| --- | --- | --- |', ...rows].join('\n'));
console.log(`\nprotocol: ${logFile}`);

/** Ein Pfad mit `backstube-triage` aus den Tool-Calls, sonst aus der Antwort, sonst `none`. */
function skillDir(tools: string, answer: string): string {
  const hit =
    /(?:~|\/)[^\s"'`\\]*backstube-triage/.exec(tools) ?? /\S*backstube-triage\S*/.exec(answer);
  return hit?.[0] ?? (answer.trim() || 'none');
}

function exists(path: string): string {
  try {
    readFileSync(path);
    return 'yes';
  } catch {
    return 'no';
  }
}
