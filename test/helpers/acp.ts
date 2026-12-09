import { writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Ein Turn des Fake-Agenten; der `n`-te `session/prompt` liest den `n`-ten Eintrag. */
export type FakeTurn = {
  /** Anzahl `agent_message_chunk`-Updates vor allem anderen. */
  updates?: number;
  /** Permission-Anfragen in dieser Reihenfolge; `mcpServer` landet in `_meta.claudeCode.mcpServer.name`. */
  permissions?: {
    kind: string;
    name?: string;
    rawInput?: unknown;
    title?: string;
    locations?: string[];
    mcpServer?: string;
  }[];
  /**
   * Git-Arbeit im `cwd` aus `session/new`, vor den MCP-Aufrufen: `abortMerge` bricht einen offenen
   * Merge ab, dann werden `files` (Pfad → Inhalt) geschrieben, genau diese per `git add` vorgemerkt
   * und mit `message` committet, als Autor und Committer `fake-acp-agent` statt der Git-Config des
   * Menschen. Steht ein Merge offen, schließt der Commit ihn ab. Im Record steht `git` mit `cwd`,
   * der Spitze davor (`head`) und dem Commit.
   */
  git?: { files: Record<string, string>; message: string; abortMerge?: boolean };
  /**
   * Tool-Aufrufe mit Rückfrage, nach `updates`, in dieser Reihenfolge und ohne auf Antworten zu
   * warten (so kommt eine zweite Elicitation, während die erste offen ist): je Eintrag ein
   * `agent_message_chunk` mit `text`, ein `session/update` `tool_call` mit `toolCallId` (Default
   * `ask-<turn>-<i>`), `_meta.claudeCode.toolName` (Default `AskUserQuestion`) und leerem
   * `rawInput`, dann mit `form` ein `elicitation/create` mit `{sessionId, mode: 'form', toolCallId,
   * …form}`. `toolCallId: null` spielt die Elicitation eines MCP-Servers: kein `tool_call`, keine
   * ID. Alle Nachrichten gehen in einem Schreibvorgang hinaus (`cork`), so liegen sie in der
   * Leitung, auch wenn der Client die Session nach der ersten beendet. Der Turn wartet alle
   * Antworten ab; jede steht als `elicitation/create` mit `result` im Record.
   */
  ask?: { toolCallId?: string | null; toolName?: string; text?: string; form?: object }[];
  /** Tool-Aufrufe gegen Server aus `session/new.mcpServers`. */
  mcp?: { server: string; tool: string; args: object }[];
  /**
   * `sleep`: ein `sleep 3600` in der Prozessgruppe des Fake, seine PID steht im Record.
   * `sleep-inherit`: ebenso, erbt aber stdout des Fake und hält damit die Leitung zum Client offen.
   * `sleep-escape`: wie `sleep-inherit`, aber in eigener Prozessgruppe.
   * `sleep-stubborn`: ein `sleep 3600` in der Gruppe, das `SIGTERM` ignoriert und keine Leitung
   * zum Client hält; die Gruppe überlebt so das Ende des Fake bis zum `SIGKILL`. Seine PID steht
   * in `childLifeline`, sobald es `SIGTERM` ignoriert; die FIFO bleibt danach nicht offen.
   */
  child?: 'sleep' | 'sleep-inherit' | 'sleep-escape' | 'sleep-stubborn' | 'none';
  /**
   * FIFO (etwa aus `lifeline`), die das Kind offen hält (`sleep` als stdout, die anderen als
   * stderr); der Fake schreibt die PID des Kinds hinein. So sieht ein Test dessen Ende als Ereignis.
   */
  childLifeline?: string;
  /** SIGTERM und das Ende von stdin werden ignoriert (für den SIGKILL-Pfad der Runtime). */
  ignoreSigterm?: boolean;
  /**
   * `session/cancel` lässt den Turn weiterlaufen. Ohne das zieht der Fake auf `session/cancel` jede
   * offene Elicitation per `$/cancel_request` zurück und beendet den Turn mit `cancelled`, wie der
   * Adapter (`rueckfragen.md §3.8`).
   */
  ignoreCancel?: boolean;
  /** `mid_turn`: Prozess endet vor der Antwort auf `session/prompt`; `after_turn`: danach. */
  exit?: 'after_turn' | 'mid_turn' | 'never';
  stopReason?: 'end_turn' | 'cancelled';
};

export type FakeScript = {
  turns: FakeTurn[];
  /**
   * Turns je Start des Fake: Der `n`-te Prozess mit diesem Record (gezählt an den
   * `start`-Einträgen) liest `sessions[n]`; fehlt der Eintrag, gelten `turns`. So spielt ein
   * Kommando mehrere Sessions nacheinander, etwa einen Absturz und den Neustart. Die Starts müssen
   * aufeinander folgen: Zwei gleichzeitige könnten dieselbe Nummer zählen.
   */
  sessions?: FakeTurn[][];
  /**
   * Turns je Issue und Phase, gelesen aus dem ersten Prompt einer Session (``Issue `<id>` `` und
   * ``phase `<name>` `` im Start-Prompt, `backstube.md §2.8`): Schlüssel `<id> <phase>`, die `n`-te
   * Session mit diesem Schlüssel liest den `n`-ten Eintrag. Gezählt wird an den `script`-Einträgen
   * im Record; so laufen Sessions verschiedener Issues gleichzeitig, ohne sich die Zählung zu
   * nehmen. Ohne Schlüssel oder Eintrag gelten `sessions` bzw. `turns`.
   */
  prompts?: Record<string, FakeTurn[][]>;
  /**
   * Was `initialize` anbietet: `additionalDirectories` und `resume` unter `sessionCapabilities`,
   * `loadSession` als eigenes Flag. `session/resume` und `session/load` beantwortet der Fake immer,
   * mit `modes` und `configOptions` wie `session/new`, aber ohne `sessionId`; `session/load` spielt
   * vorher einen Verlauf ab: ein `tool_call` von `AskUserQuestion` und ein `agent_message_chunk`
   * `replay`.
   */
  capabilities?: { additionalDirectories?: boolean; loadSession?: boolean; resume?: boolean };
  /** `session/resume` und `session/load` scheitern mit -32603 `session not found`. */
  resumeError?: true;
  /**
   * Wie die Session ihre Modi anbietet: `modes` (Default, wie Claude Code) oder als Config-Option
   * der Kategorie `mode` mit `build` und `plan`, aktiv `build` (wie OpenCode, `backstube.md §3.33`).
   */
  modesAs?: 'modes' | 'config_option';
};

export type RecordEntry = { method: string; params: unknown; result?: unknown };

const AGENT = join(import.meta.dirname, 'fake-acp-agent.ts');

/**
 * Schreibt das Skript nach `dir` und liefert das Kommando des Fake-Agenten samt Pfad der
 * Record-Datei (NDJSON, eine Zeile je Ereignis).
 */
export function fakeAgentCommand(
  script: FakeScript,
  dir: string,
): { command: string[]; record: string } {
  const file = join(dir, 'script.json');
  const record = join(dir, 'record.ndjson');
  writeFileSync(file, JSON.stringify(script));
  return { command: [process.execPath, AGENT, file, record], record };
}

/** Liest die Record-Datei; eine nie angelegte Datei ist ein leerer Record. */
export async function readRecord(record: string): Promise<RecordEntry[]> {
  let text: string;
  try {
    text = await readFile(record, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return text
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as RecordEntry);
}
