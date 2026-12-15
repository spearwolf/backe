/**
 * Was eine Worker-Session beim Start mitbekommt (`backstube.md §2.11.2`, §2.11.3, §2.12): Env mit
 * Port-Bereich, `backe mcp` als MCP-Server ihrer Identität, auf Wunsch die Projekt-MCP-Server aus
 * `.mcp.json` und die Permission-Allowlist.
 */
import { isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { type Env, envValue, findOnPath } from '../context/paths.ts';
import { readConfigText } from '../context/user-config.ts';
import { BackeError, schemaError } from '../core/errors.ts';
import type { LoopConfig } from './config.ts';
import { DEFAULT_ALLOW } from './runtime/allow.ts';
import type { McpServerSpec, SessionMode, SpawnSpec } from './runtime/types.ts';
import { m } from './session.messages.ts';

/**
 * Wie eine Session `backe mcp` startet: das Kommando von `backe` selbst (erstes Element absolut),
 * der Backlog, die Env der Engine und das aufgelöste `BACKE_HOME`.
 */
export type BackeLaunch = { command: string[]; backlog: string; env: Env; backeHome: string };

/**
 * Beginn des Port-Bereichs einer Identität: `ports.base + k · ports.span`, `k` ist der Index in
 * `slots`, der Reviewer folgt mit `k = slots.length`; die Merge-Worktrees bekommen den Bereich
 * dahinter. Eine andere Identität hat keinen Bereich (`validation`).
 */
export function portBase(cfg: LoopConfig, identity: string): number {
  const slot = cfg.slots.indexOf(identity);
  const k = slot >= 0 ? slot : identity === cfg.reviewer ? cfg.slots.length : undefined;
  if (k === undefined) throw new BackeError('validation', m.noPortRange(identity));
  return cfg.ports.base + k * cfg.ports.span;
}

/**
 * Port-Basis des Merge-Worktrees von `repo` (`backstube.md §2.12`): `k = slots.length + 1 + i`, `i`
 * der Index des Repos in `cfg.repos`. Ein Repo ohne Eintrag hat keinen Merge-Worktree (`validation`).
 */
export function mergePortBase(cfg: LoopConfig, repo: string): number {
  const i = Object.keys(cfg.repos).indexOf(repo);
  if (i < 0) throw new BackeError('validation', m.noMergeWorktree(repo));
  return cfg.ports.base + (cfg.slots.length + 1 + i) * cfg.ports.span;
}

/**
 * Env einer Session nach §2.12 plus `BACKE_USER`; `slot` ist die Identität der Session. `backeHome`
 * ist das absolute `BACKE_HOME`, falls die Engine eines gesetzt bekam: Geerbte `BACKE_*` fallen
 * beim Start weg (`agentEnv` in `runtime/acp.ts`). Die Triage startet keine Server und hat keinen
 * Port-Bereich (§2.10.3), ihre Env darum keine Port-Basis.
 */
export function sessionEnv(i: {
  cfg: LoopConfig;
  slot: string;
  issue: string;
  phase: string;
  backeHome?: string;
}): Record<string, string> {
  return {
    ...(i.backeHome === undefined ? {} : { BACKE_HOME: i.backeHome }),
    BACKE_USER: i.slot,
    BACKE_LOOP: '1',
    BACKE_LOOP_ISSUE: i.issue,
    BACKE_LOOP_PHASE: i.phase,
    BACKE_LOOP_SLOT: i.slot,
    ...(i.slot === i.cfg.triage ? {} : { BACKE_LOOP_PORT_BASE: String(portBase(i.cfg, i.slot)) }),
  };
}

/**
 * `backe mcp` für den Backlog, signiert als `slot` (§2.11.3). `BACKE_HOME` geht nur mit, wenn die
 * Env der Engine es setzt, dann absolut: Die Session läuft in einem anderen Verzeichnis.
 */
export function backeMcpServer(i: {
  backeCommand: string[];
  backlog: string;
  slot: string;
  env: Env;
  backeHome: string;
}): McpServerSpec {
  const home = ownHome(i.env, i.backeHome);
  return {
    name: 'backe',
    command: [...i.backeCommand, 'mcp', '--backlog', i.backlog],
    env: { BACKE_USER: i.slot, ...(home === undefined ? {} : { BACKE_HOME: home }) },
  };
}

/** Das absolute `BACKE_HOME` für Session oder Merge-Job, falls die Env der Engine es setzt. */
export const ownHome = (env: Env, backeHome: string): string | undefined =>
  envValue(env, 'BACKE_HOME') === undefined ? undefined : backeHome;

/** Node-Flags, die ein Kindprozess nicht erben soll: Debugger und Watch-Modus. */
const UNSAFE_EXEC_ARG = /^--(inspect|debug|watch)/;
/** Davon die Formen, deren Wert als eigenes Argument folgt. */
const UNSAFE_WITH_VALUE = new Set(['--inspect-port', '--debug-port', '--watch-path']);

type Proc = { execPath: string; execArgv: readonly string[]; argv: readonly string[] };

/**
 * Das Kommando, mit dem dieser Prozess als `backe` lief: `node`, seine Flags ohne Debugger und
 * Watch-Modus, das Skript absolut gegen `cwd` (Default `process.cwd`).
 */
export function defaultBackeCommand(proc: Proc & { cwd?: () => string } = process): string[] {
  const flags: string[] = [];
  for (let i = 0; i < proc.execArgv.length; i++) {
    const arg = proc.execArgv[i] as string;
    if (!UNSAFE_EXEC_ARG.test(arg)) flags.push(arg);
    else if (UNSAFE_WITH_VALUE.has(arg)) i++;
  }
  const script = proc.argv[1];
  const cwd = proc.cwd ?? (() => process.cwd());
  return [proc.execPath, ...flags, ...(script === undefined ? [] : [resolve(cwd(), script)])];
}

/** Ein Eintrag aus `.mcp.json`; HTTP- und SSE-Einträge tragen `url` statt `command`. */
const EntrySchema = z.object({
  type: z.string().optional(),
  command: z.string().min(1).optional(),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({}),
});

const McpJsonSchema = z.object({ mcpServers: z.record(z.string(), EntrySchema).default({}) });

/**
 * ACP verlangt ein absolutes Kommando: ohne Pfad über den `PATH` der Engine, relativ gegen `cwd`.
 * Ein unauflösbarer Name bleibt, wie er ist; dann meldet der Agent den Fehler.
 */
async function absoluteCommand(command: string, cwd: string, env: Env): Promise<string> {
  if (isAbsolute(command)) return command;
  if (command.includes('/')) return resolve(cwd, command);
  return (await findOnPath(env, command)) ?? command;
}

/** `${VAR}` und `${VAR:-default}`, wie Claude Code sie in `.mcp.json` expandiert. */
const MCP_VAR = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

/** Expandiert `MCP_VAR` aus `env`; eine Variable ohne Wert und ohne Default ist `validation`. */
function expandVars(value: string, env: Env, file: string, server: string): string {
  return value.replace(MCP_VAR, (_all, name: string, fallback: string | undefined) => {
    const found = envValue(env, name) ?? fallback;
    if (found === undefined) throw new BackeError('validation', m.mcpJsonVar(file, server, name));
    return found;
  });
}

/**
 * Die stdio-Einträge aus `<cwd>/.mcp.json` (`mcpServers.<name>.{command,args,env}`), in ihrer
 * Reihenfolge, mit `${VAR}` und `${VAR:-default}` aus `env`. HTTP- und SSE-Einträge bleiben dem
 * Harness, ein Eintrag `backe` gehört `backe mcp`. Ohne Datei keine; Syntax- und Schemafehler
 * sowie eine Variable ohne Wert und Default als `validation`.
 */
export async function projectMcpServers(cwd: string, env: Env): Promise<McpServerSpec[]> {
  const file = join(cwd, '.mcp.json');
  const text = await readConfigText(file);
  if (text === undefined) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new BackeError('validation', m.mcpJsonSyntax(file, (error as Error).message));
  }
  const parsed = McpJsonSchema.safeParse(raw);
  if (!parsed.success) throw schemaError(file, parsed.error);
  const servers: McpServerSpec[] = [];
  for (const [name, entry] of Object.entries(parsed.data.mcpServers)) {
    if (name === 'backe' || entry.command === undefined) continue;
    if (entry.type !== undefined && entry.type !== 'stdio') continue;
    const expand = (value: string) => expandVars(value, env, file, name);
    const command = await absoluteCommand(expand(entry.command), cwd, env);
    servers.push({
      name,
      command: [command, ...entry.args.map(expand)],
      env: Object.fromEntries(Object.entries(entry.env).map(([k, v]) => [k, expand(v)])),
    });
  }
  return servers;
}

/**
 * Env, MCP-Server, Allowlist und Sperrlisten-Hook eines Starts. Die Allowlist ist
 * `harnesses.<h>.allow`, sonst alles außer der Sperrliste. Projekt-Server nur mit
 * `harnesses.<h>.project_mcp`, nach `backe mcp`.
 */
export async function sessionParts(i: {
  cfg: LoopConfig;
  backe: BackeLaunch;
  slot: string;
  issue: string;
  phase: string;
  harness: string;
  cwd: string;
  mode: SessionMode;
  /** Zusätzliche Verzeichnisse der Session (§2.8 Punkt 6): Ihre MCP-Server und `CLAUDE.md` kommen mit. */
  addDirs?: readonly string[];
  /** Run der Session; mit ihm bekommt ein Harness im Modus `auto` die Sperrliste als Hook. */
  run?: string;
}): Promise<Pick<SpawnSpec, 'env' | 'mcpServers' | 'allow' | 'guard'>> {
  const harness = i.cfg.harnesses[i.harness];
  const backe = backeMcpServer({
    backeCommand: i.backe.command,
    backlog: i.backe.backlog,
    slot: i.slot,
    env: i.backe.env,
    backeHome: i.backe.backeHome,
  });
  const servers = [backe];
  // Die Projekt-Server lädt Claude Code im Arbeitsverzeichnis selbst, die der Neben-Verzeichnisse nicht.
  const dirs = [...(harness?.project_mcp === true ? [i.cwd] : []), ...(i.addDirs ?? [])];
  for (const dir of dirs) {
    for (const server of await projectMcpServers(dir, i.backe.env)) {
      if (!servers.some((s) => s.name === server.name)) servers.push(server);
    }
  }
  const home = ownHome(i.backe.env, i.backe.backeHome);
  return {
    env: {
      ...sessionEnv({
        cfg: i.cfg,
        slot: i.slot,
        issue: i.issue,
        phase: i.phase,
        ...(home === undefined ? {} : { backeHome: home }),
      }),
      // Sonst lädt Claude Code aus `--add-dir` nur die Skills, nicht die `CLAUDE.md`.
      ...(i.addDirs?.length ? { CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: '1' } : {}),
    },
    mcpServers: servers,
    allow: allowFor(i.cfg, i.harness),
    ...(harness?.mode === AUTO_MODE && i.run !== undefined
      ? { guard: guardCommand(i.backe, i.mode, i.run) }
      : {}),
  };
}

/** Der Modus, in dem ein Harness keine Permission-Anfragen stellt (`backstube.md §3.32`). */
export const AUTO_MODE = 'auto';

/** Ein Argument für die Shell des Hooks: in einfachen Quotes, darin jedes `'` als `'\''`. */
const shellQuote = (arg: string): string => `'${arg.replaceAll("'", "'\\''")}'`;

/**
 * `backe loop guard` für eine Session als ein Shell-Kommando: dieselbe `backe`-Fassung wie
 * `backe mcp`, der Backlog ausdrücklich, weil die Session in einem anderen Verzeichnis läuft.
 */
export function guardCommand(backe: BackeLaunch, mode: SessionMode, run: string): string {
  return [
    ...backe.command,
    'loop',
    'guard',
    '--backlog',
    backe.backlog,
    '--mode',
    mode,
    '--run',
    run,
  ]
    .map(shellQuote)
    .join(' ');
}

/** Die Allowlist eines Starts: `harnesses.<h>.allow`, sonst alles außer der Sperrliste. */
export function allowFor(cfg: LoopConfig, harness: string): string[] {
  return cfg.harnesses[harness]?.allow ?? [...DEFAULT_ALLOW];
}
