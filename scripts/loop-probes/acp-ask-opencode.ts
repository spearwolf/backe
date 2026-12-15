/**
 * Gegenstück zu `acp-ask.ts` für OpenCode (`rueckfragen.md` §4, »Fragewerkzeug anderer Harnesses«):
 * Kommt OpenCodes `question`-Tool über ACP als Form-Elicitation an, und hat ein Subagent es? Drei
 * Sessions, je ein Prozess:
 *
 * 1. `main`: Die Hauptsession (Agent `build`) fragt selbst; die Elicitation wird mit der zweiten
 *    Option jeder Frage beantwortet.
 * 2. `subagent`: Die Hauptsession startet den Subagent `general`, der fragen soll, mit der
 *    eingebauten Config (dort `question: deny`).
 * 3. `subagent-allowed`: dasselbe mit `agent.general.permission.question: allow` in der Config.
 *
 * Ausgabe ist eine Tabelle, kein Pass/Fail; das Roh-Protokoll liegt unter dem ausgegebenen Pfad.
 * Aufruf: `node scripts/loop-probes/acp-ask-opencode.ts [model]`, Default wie `acp-opencode.ts`.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { INIT, Probe, row, tempDir } from './client.ts';

const MODEL = process.argv[2] ?? 'openrouter/moonshotai/kimi-k3.1-pro';
const dir = tempDir('ask-opencode');
const repo = join(dir, 'repo');
mkdirSync(repo);
execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
execFileSync(
  'git',
  ['-c', 'user.name=p', '-c', 'user.email=p@p', 'commit', '-q', '--allow-empty', '-m', 'init'],
  { cwd: repo },
);

const init = {
  ...INIT,
  clientCapabilities: { ...INIT.clientCapabilities, elicitation: { form: {} } },
};
const rows: string[] = [];
const logs: Record<string, unknown> = {};

type Schema = {
  properties?: Record<
    string,
    { oneOf?: { const: string }[]; items?: { anyOf?: { const: string }[] } }
  >;
};
type Elicitation = { toolCallId?: string; message?: string; requestedSchema?: Schema };
type ToolCall = { toolCallId?: string; sessionUpdate?: string; title?: string; rawInput?: unknown };

/** Je Auswahlfeld die zweite Option; freie Felder bleiben leer. */
function secondOptions(schema: Schema | undefined): Record<string, unknown> {
  const answer: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(schema?.properties ?? {})) {
    if (field.oneOf?.[1]) answer[key] = field.oneOf[1].const;
    else if (field.items?.anyOf?.[1]) answer[key] = [field.items.anyOf[1].const];
  }
  return answer;
}

async function run(name: string, config: object, text: string): Promise<void> {
  const env = { ...process.env, OPENCODE_CONFIG_CONTENT: JSON.stringify(config) };
  const probe = new Probe(repo, env, ['opencode', 'acp']);
  const started = await probe.request('initialize', init);
  rows.push(row(`${name}: initialize`, started.error ? 'error' : 'ok', started.error ?? ''));
  const created = await probe.request('session/new', { cwd: repo, mcpServers: [] });
  const sessionId = (created.result as { sessionId?: string } | undefined)?.sessionId;
  rows.push(
    row(`${name}: session/new`, created.error ? 'error' : 'ok', created.error ?? sessionId),
  );
  if (sessionId !== undefined) {
    const model = await probe.request('session/set_config_option', {
      sessionId,
      configId: 'model',
      value: MODEL,
    });
    rows.push(row(`${name}: model ${MODEL}`, model.error ? 'error' : 'ok', model.error ?? ''));
    let asked = 0;
    probe.handlers.set('elicitation/create', async (params) => {
      asked++;
      const e = params as Elicitation;
      const call = (probe.toolCalls as ToolCall[]).find((u) => u.toolCallId === e.toolCallId);
      rows.push(row(`${name}: elicitation/create`, 'received', e));
      rows.push(row(`${name}: tool call of the elicitation`, call ? 'found' : 'none', call ?? ''));
      return { action: 'accept', content: secondOptions(e.requestedSchema) };
    });
    const res = await probe.request(
      'session/prompt',
      { sessionId, prompt: [{ type: 'text', text }] },
      600_000,
    );
    const stop = (res.result as { stopReason?: string } | undefined)?.stopReason ?? 'error';
    rows.push(row(`${name}: prompt`, stop, { text: probe.text.trim(), error: res.error }));
    // Der Input kommt gestreamt: je Tool-Call zählt das letzte Update mit `rawInput`.
    const updates = probe.toolCalls as ToolCall[];
    const tools = updates
      .filter((u) => u.sessionUpdate === 'tool_call')
      .map((u) => ({
        title: u.title,
        rawInput: updates.findLast((v) => v.toolCallId === u.toolCallId && v.rawInput)?.rawInput,
      }));
    rows.push(row(`${name}: tool calls`, `${tools.length}`, tools));
    if (asked === 0) rows.push(row(`${name}: elicitation/create`, 'none', ''));
  }
  rows.push(row(`${name}: unknown agent requests`, `${probe.unknown.length}`, probe.unknown));
  logs[name] = probe.log;
  probe.close();
  await probe.exited;
}

const ask = (reply: string) =>
  `use the question tool to ask exactly one question: "Which fruit should the probe use?" with the header "Fruit" and the two options "apple" and "pear". Do not answer it yourself. After you get the answer, reply with "${reply}" only.`;
const delegate = `Use your subagent tool to start exactly one subagent of type general. Do not use the question tool yourself and do not answer any question yourself. Give the subagent this task, word for word:

First check whether a tool named question is in your tool list. If it is not, reply with "question: missing" only. If it is, ${ask('question: present; fruit: <answer>')}

When the subagent is done, reply with "subagent: <its reply verbatim>" only.`;

await run('main', {}, `Without using any other tool, ${ask('fruit: <answer>')}`);
await run('subagent', {}, delegate);
await run(
  'subagent-allowed',
  { agent: { general: { permission: { question: 'allow' } } } },
  delegate,
);

const logFile = join(dir, 'protocol.json');
writeFileSync(logFile, JSON.stringify(logs, null, 2));
console.log(['| prüfung | ergebnis | beleg |', '| --- | --- | --- |', ...rows].join('\n'));
console.log(`\nprotocol: ${logFile}`);
