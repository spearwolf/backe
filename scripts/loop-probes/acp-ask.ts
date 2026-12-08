/**
 * Vorab-Prüfung (f) nach `rueckfragen.md` §4.2: Trägt der ACP-Adapter von Claude Code Rückfragen per
 * `AskUserQuestion` als Form-Elicitation, das Parken einer Session mit offener Frage und ihre
 * Fortsetzung in einem neuen Prozess? Eine Session, fünf Abschnitte:
 *
 * 1. `live`: Elicitation sofort mit `accept` beantworten; dazu der Tool-Call, auf den sie verweist.
 * 2. `cancel`: Elicitation offen lassen, `session/cancel` schicken, Prozess beenden.
 * 3. `resume-after-cancel`: neuer Prozess, `session/resume`, Prompt mit der Antwort.
 * 4. `kill`: Elicitation offen lassen und den Prozess ohne `session/cancel` beenden.
 * 5. `resume-after-kill`, danach `load`: neuer Prozess je mit `session/resume` bzw. `session/load`.
 *
 * Ob der Kontext die Pausen überlebt, zeigt ein Codewort aus dem ersten Prompt. Ausgabe ist eine
 * Tabelle, kein Pass/Fail; die Roh-Protokolle liegen unter den ausgegebenen Pfaden. Aufruf:
 * `node scripts/loop-probes/acp-ask.ts [modeId]` (Default `auto` wie ein Worker, `-` lässt den
 * Modus des Hosts).
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { INIT, Probe, row, tempDir } from './client.ts';

const dir = tempDir('ask');
const repo = join(dir, 'repo');
mkdirSync(repo);
const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=p', '-c', 'user.email=p@p', ...args], { cwd: repo });
git('init', '-q', '-b', 'main');
git('commit', '-q', '--allow-empty', '-m', 'init');

const mode = process.argv[2] ?? 'auto';
const meta = { claudeCode: { options: { settings: { remoteControlAtStartup: false } } } };
const init = {
  ...INIT,
  clientCapabilities: { ...INIT.clientCapabilities, elicitation: { form: {} } },
};
const setup = { cwd: repo, _meta: meta, mcpServers: [] };
const WORD = 'ZEBRA-9';
const ask = (question: string, header: string, a: string, b: string, reply: string) =>
  `Use the AskUserQuestion tool to ask exactly one question: "${question}" with the header "${header}" and the two options "${a}" and "${b}". Do not answer it yourself. After you get the answer, reply with "${reply}" only.`;

const rows: string[] = [];
const probes: [string, Probe][] = [];

type Elicitation = { toolCallId?: string; message?: string; requestedSchema?: unknown };
type ToolCall = { toolCallId?: string; sessionUpdate?: string };

async function start(name: string): Promise<Probe> {
  const probe = new Probe(repo);
  probes.push([name, probe]);
  const res = await probe.request('initialize', init);
  const caps = (
    res.result as
      | { agentCapabilities?: { loadSession?: boolean; sessionCapabilities?: object } }
      | undefined
  )?.agentCapabilities;
  rows.push(
    row(
      `${name}: initialize`,
      res.error ? 'error' : 'ok',
      res.error ?? {
        loadSession: caps?.loadSession,
        resume: caps?.sessionCapabilities !== undefined && 'resume' in caps.sessionCapabilities,
      },
    ),
  );
  return probe;
}

async function setMode(probe: Probe, sessionId: string, name: string): Promise<void> {
  if (mode === '-') return;
  const set = await probe.request('session/set_mode', { sessionId, modeId: mode });
  rows.push(row(`${name}: set_mode ${mode}`, set.error ? 'error' : 'ok', set.error ?? ''));
}

async function prompt(probe: Probe, sessionId: string, name: string, text: string): Promise<void> {
  probe.text = '';
  const res = await probe.request(
    'session/prompt',
    { sessionId, prompt: [{ type: 'text', text }] },
    600_000,
  );
  const stop = (res.result as { stopReason?: string } | undefined)?.stopReason;
  rows.push(row(`${name}: prompt`, stop ?? 'error', { text: probe.text.trim(), error: res.error }));
}

/** Das erste Update des Tool-Calls, auf den die Elicitation verweist: Titel, `_meta`, `rawInput`. */
function toolCallOf(probe: Probe, id: string | undefined): unknown {
  return (probe.toolCalls as ToolCall[]).find((u) => id !== undefined && u.toolCallId === id);
}

/** Zieht der Agent die offene Elicitation zurück (`$/cancel_request` an den Client)? */
function withdrawn(probe: Probe): unknown[] {
  return probe.log
    .filter((e) => e.dir === 'in' && e.msg.method === '$/cancel_request')
    .map((e) => e.msg.params);
}

/** Lässt die nächste Elicitation offen und ruft `then` mit ihr auf. */
function holdNext(probe: Probe, name: string, then: () => void): void {
  probe.handlers.set('elicitation/create', (params) => {
    const p = params as Elicitation;
    rows.push(row(`${name}: elicitation/create`, 'received', { toolCallId: p.toolCallId }));
    then();
    return new Promise(() => {});
  });
}

// 1. live
const a = await start('live');
const created = await a.request('session/new', setup);
const sessionId = (created.result as { sessionId?: string } | undefined)?.sessionId;
rows.push(row('live: session/new', created.error ? 'error' : 'ok', created.error ?? sessionId));
if (sessionId === undefined) {
  a.close();
  throw new Error('session/new failed, see the table');
}
await setMode(a, sessionId, 'live');
let live: Elicitation | undefined;
a.handlers.set('elicitation/create', async (params) => {
  live = params as Elicitation;
  rows.push(row('live: elicitation/create', 'received', live));
  const call = toolCallOf(a, live.toolCallId);
  rows.push(row('live: tool call of the elicitation', call ? 'found' : 'none', call ?? ''));
  return { action: 'accept', content: { question_0: 'blue', question_0_custom: 'probe note' } };
});
await prompt(
  a,
  sessionId,
  'live',
  `Remember the code word ${WORD}; I will ask for it later. ${ask('Which color should the probe use?', 'Color', 'red', 'blue', 'chosen: <answer>; note: <note or none>')}`,
);
if (live === undefined) rows.push(row('live: elicitation/create', 'none', 'AskUserQuestion?'));

// 2. cancel
holdNext(a, 'cancel', () => a.notify('session/cancel', { sessionId }));
await prompt(
  a,
  sessionId,
  'cancel',
  ask('Which size should the probe use?', 'Size', 'small', 'large', 'size: <answer>'),
);
rows.push(row('cancel: $/cancel_request', withdrawn(a).length > 0 ? 'yes' : 'no', withdrawn(a)));
a.close();
await a.exited;

const check = `reply with "<the answer>; code word: <the code word you were asked to remember>; last question: <the question you asked last>" only`;

// 3. resume-after-cancel
const b = await start('resume-after-cancel');
const resumed = await b.request('session/resume', { sessionId, ...setup });
rows.push(
  row('resume-after-cancel: session/resume', resumed.error ? 'error' : 'ok', resumed.error ?? ''),
);
await setMode(b, sessionId, 'resume-after-cancel');
await prompt(
  b,
  sessionId,
  'resume-after-cancel',
  `Backstube resume. Your questions were answered while the session was parked: 1. "Which size should the probe use?" → "large" (by human). Continue where you stopped: ${check}`,
);

// 4. kill
holdNext(b, 'kill', () => b.close());
await prompt(
  b,
  sessionId,
  'kill',
  ask('Which shape should the probe use?', 'Shape', 'circle', 'square', 'shape: <answer>'),
);
rows.push(row('kill: exit code', 'exited', String(await b.exited)));

// 5. resume-after-kill
const c = await start('resume-after-kill');
const again = await c.request('session/resume', { sessionId, ...setup });
rows.push(
  row('resume-after-kill: session/resume', again.error ? 'error' : 'ok', again.error ?? ''),
);
await setMode(c, sessionId, 'resume-after-kill');
await prompt(
  c,
  sessionId,
  'resume-after-kill',
  `Backstube resume. Your questions were answered while the session was parked: 1. "Which shape should the probe use?" → "square" (by human). Continue where you stopped: ${check}`,
);
c.close();
await c.exited;

// 5b. load: Replay statt Wiederaufnahme
const d = await start('load');
const loaded = await d.request('session/load', { sessionId, ...setup });
const replayed = d.log.filter((e) => e.dir === 'in' && e.msg.method === 'session/update').length;
rows.push(
  row('load: session/load', loaded.error ? 'error' : 'ok', {
    error: loaded.error,
    replayedUpdates: replayed,
  }),
);
await setMode(d, sessionId, 'load');
await prompt(d, sessionId, 'load', `Reply with the code word you were asked to remember only.`);
d.close();
await d.exited;

for (const [name, probe] of probes) {
  rows.push(row(`${name}: unknown agent requests`, `${probe.unknown.length}`, probe.unknown));
}
const files = probes.map(([name, probe]) => {
  const file = join(dir, `protocol-${name}.json`);
  writeFileSync(file, JSON.stringify(probe.log, null, 2));
  return file;
});
console.log(['| prüfung | ergebnis | beleg |', '| --- | --- | --- |', ...rows].join('\n'));
console.log(`\nsession: ${sessionId}, code word: ${WORD}`);
for (const file of files) console.log(`protocol: ${file}`);
