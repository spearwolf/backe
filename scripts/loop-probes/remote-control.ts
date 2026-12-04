/**
 * Vorab-Prüfung (c) nach `backstube.md §5`, Ergebnis in §3.31: lässt sich eine interaktive Claude-Code-Session mit
 * initialem Prompt und aktiver Remote Control aus einem Skript in einer tmux-Session starten
 * (`backstube.md §2.11.1`, `§4.1`)? Die Prüfungen 1 bis 4 liest das Skript aus dem Pane, Prüfung 5
 * (App, Benachrichtigung) bleibt dem Menschen. Die tmux-Session bleibt danach stehen; `--kill`
 * räumt sie und das Temp-Verzeichnis auf.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { echoServer, row, tempDir } from './client.ts';

const SESSION = 'bs-ask-probe';
const TARGET = `=${SESSION}`;
// capture-pane und display-message brauchen ein Pane-Ziel; `=name` allein löst nur Sessions auf.
const PANE = `=${SESSION}:`;
const STATE = join(tmpdir(), 'backe-probe-remote-control.json');
const WAIT_MS = 120_000;
const POLL_MS = 2_000;

const tmux = (...args: string[]): string =>
  execFileSync('tmux', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
const tmuxHas = (): boolean => {
  try {
    tmux('has-session', '-t', TARGET);
    return true;
  } catch {
    return false;
  }
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const arg = process.argv[2];
if (arg === '--help' || arg === '-h') {
  console.log(
    [
      'node scripts/loop-probes/remote-control.ts          startet die Probe, lässt die tmux-Session stehen',
      'node scripts/loop-probes/remote-control.ts --kill   beendet die Session und löscht das Temp-Verzeichnis',
    ].join('\n'),
  );
  process.exit(0);
}
if (arg === '--kill') {
  if (tmuxHas()) tmux('kill-session', '-t', TARGET);
  if (existsSync(STATE)) {
    const { dir } = JSON.parse(readFileSync(STATE, 'utf8')) as { dir: string };
    if (typeof dir !== 'string' || !dir.startsWith(join(tmpdir(), 'backe-probe-'))) {
      console.error(
        `verweigert: ${String(dir)} liegt nicht unter ${join(tmpdir(), 'backe-probe-')}*`,
      );
      process.exit(1);
    }
    rmSync(dir, { recursive: true, force: true });
    rmSync(STATE, { force: true });
    console.log(`beendet, gelöscht: ${dir}`);
  } else {
    console.log(`kein Zustand unter ${STATE}, nichts zu löschen`);
  }
  process.exit(0);
}
if (arg !== undefined) {
  console.error(`unbekanntes Argument ${arg}; siehe --help`);
  process.exit(2);
}
if (tmuxHas()) {
  console.error(`tmux-Session ${SESSION} läuft schon; Abbruch. Mit --kill beenden.`);
  process.exit(1);
}

const dir = tempDir('remote-control');
const clone = join(dir, 'clone');
const wt = join(dir, 'wt');
const marker = join(dir, 'echo-calls.ndjson');
const server = echoServer(dir, marker);
mkdirSync(clone);
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=p', '-c', 'user.email=p@p', ...args], {
    cwd,
    encoding: 'utf8',
  });
git(clone, 'init', '-q', '-b', 'main');
writeFileSync(join(clone, 'README.md'), 'probe\n');
git(clone, 'add', 'README.md');
git(clone, 'commit', '-q', '-m', 'init');
git(clone, 'worktree', 'add', '-q', '-b', 'probe/remote-control', wt);

const settings = join(dir, 'settings.json');
writeFileSync(
  settings,
  JSON.stringify({ permissions: { allow: ['Read', 'Glob', 'Grep', 'mcp__echo'] } }),
);
const mcp = join(dir, 'mcp.json');
writeFileSync(
  mcp,
  JSON.stringify({ mcpServers: { echo: { command: process.execPath, args: [server] } } }),
);

const sessionId = randomUUID();
const name = `backe-probe-${sessionId.slice(0, 8)}`;
const prompt =
  'Call the tool echo of the MCP server echo with the text PONG-43. Then ask the human one short question and wait for the answer.';
writeFileSync(STATE, JSON.stringify({ dir, sessionId, name }));
tmux(
  'new-session',
  '-d',
  '-s',
  SESSION,
  '-x',
  '200',
  '-y',
  '50',
  '-c',
  wt,
  '--',
  'claude',
  '--remote-control',
  name,
  '--session-id',
  sessionId,
  '--settings',
  settings,
  '--mcp-config',
  mcp,
  '--strict-mcp-config',
  prompt,
  // Im selben tmux-Aufruf, damit es vor dem Ende eines früh scheiternden claude greift: der Pane bleibt samt Ausgabe stehen.
  ';',
  'set-option',
  '-t',
  PANE,
  'remain-on-exit',
  'on',
);

const pane = (): string => {
  try {
    return tmux('capture-pane', '-p', '-J', '-t', PANE, '-S', '-200');
  } catch {
    return '';
  }
};
const URL_RE = /https?:\/\/[^\s)]*(?:claude\.ai|anthropic\.com)[^\s)]*/;
const echoed = (): boolean =>
  existsSync(marker) && readFileSync(marker, 'utf8').includes('PONG-43');

const paneDead = (): string | undefined => {
  try {
    const [dead, status] = tmux(
      'display-message',
      '-p',
      '-t',
      PANE,
      '#{pane_dead} #{pane_dead_status}',
    )
      .trim()
      .split(' ');
    return dead === '1' ? `Exit-Status ${status || '?'}` : undefined;
  } catch {
    return undefined;
  }
};

let text = '';
const started = Date.now();
while (Date.now() - started < WAIT_MS) {
  await sleep(POLL_MS);
  const now = pane();
  if (now.trim() !== '') text = now; // letzte nicht leere Ausgabe behalten
  if (!tmuxHas() || paneDead() !== undefined) break;
  if (echoed() && URL_RE.test(text)) {
    await sleep(POLL_MS * 2); // die Rückfrage und eine mögliche Permission-Anfrage noch aufs Pane lassen
    text = pane();
    break;
  }
}

const exited = paneDead();
const alive = tmuxHas() && exited === undefined;
const tail = text.split('\n').slice(-60).join('\n');
const paneFile = join(dir, 'pane.txt');
writeFileSync(paneFile, tail);
const lines = text.split('\n').filter((l) => l.trim() !== '');
const last = (re: RegExp): string =>
  lines
    .filter((l) => re.test(l))
    .slice(-2)
    .join(' / ');

const TRUST_RE =
  /trust this folder|do you trust|trust the files|new mcp server|mcp server.*(approve|trust)|use this and all future/i;
const PERM_RE = /do you want to|allow this|yes, and don't ask again|permission/i;
const url = URL_RE.exec(text)?.[0];
const called = echoed();

const rows = [
  row(
    '1 Vertrauen/MCP-Abfrage',
    !alive
      ? `Session beendet (${exited ?? 'tmux-Session weg'})`
      : TRUST_RE.test(text)
        ? 'Abfrage im Pane'
        : called
          ? 'keine Abfrage'
          : 'unklar',
    last(TRUST_RE) ||
      `Echo-Server ${called ? 'wurde erreicht' : 'nicht erreicht'}, Pane: ${paneFile}`,
  ),
  row(
    '2 Prompt ohne Tastendruck',
    called ? 'Echo-Aufruf erfolgt' : 'kein Echo-Aufruf',
    called ? readFileSync(marker, 'utf8').trim() : `Pane: ${paneFile}`,
  ),
  row(
    '3 Remote-Control-URL',
    url === undefined
      ? 'keine URL im Pane'
      : url.includes(sessionId)
        ? 'URL enthält session-id'
        : 'URL ohne session-id',
    url ?? `session-id ${sessionId}, Pane: ${paneFile}`,
  ),
  row(
    '4 Allowlist greift',
    !called
      ? 'unklar (kein Echo-Aufruf)'
      : PERM_RE.test(text)
        ? 'Permission-Text im Pane'
        : 'keine Permission-Abfrage',
    last(PERM_RE) || 'Echo-Aufruf ohne Abfrage im Pane',
  ),
  row('5 App und Benachrichtigung', 'manuell', `${url ?? name} | in der App prüfen`),
];
console.log(['| prüfung | ergebnis | beleg |', '| --- | --- | --- |', ...rows].join('\n'));
console.log(`\nmanuell | ${url ?? name} | in der App prüfen`);
console.log(`session-id: ${sessionId}\nname: ${name}`);
console.log(`pane (letzte 60 Zeilen): ${paneFile}`);
console.log(`workdir: ${dir}`);
console.log(
  alive
    ? `tmux-Session ${SESSION} läuft weiter; ansehen: tmux attach -t =${SESSION}; aufräumen: node scripts/loop-probes/remote-control.ts --kill`
    : `tmux-Session ${SESSION} ist beendet (${exited ?? 'weg'}); aufräumen: node scripts/loop-probes/remote-control.ts --kill`,
);
