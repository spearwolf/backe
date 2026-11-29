/** Permission-Allowlist der Worker (`backstube.md §2.11.2`, Felder nach §3.23). */

import path from 'node:path';

/** Das, was die Allowlist an einer Permission-Anfrage des Agenten sieht. */
export type PermissionView = {
  kind: string;
  command?: string;
  paths: string[];
  mcp?: { server: string; tool: string };
};

export type AllowInput = { allow: readonly string[]; cwd: string; addDirs: readonly string[] };

export type Decision =
  | { allow: true }
  | { allow: false; reason: 'denylist' | 'not_listed' | 'outside_workdir' };

/**
 * Regel der festen Sperrliste für ein normalisiertes Teilkommando. `program` ist der Basename des
 * ersten Tokens; ohne weitere Felder sperrt die Regel das Programm vollständig.
 */
export type DenyRule = {
  program: string;
  /** Globale git-Optionen (vor dem Subkommando), die allein schon sperren. */
  options?: readonly string[];
  /** Gesperrte Subkommandos. */
  subcommands?: readonly string[];
  /** Subkommando, gesperrt, sofern sein erstes Argument nicht auf `allowedFirstArg` passt. */
  guarded?: { subcommand: string; allowedFirstArg: RegExp };
  /** Subkommando, gesperrt bei einem dieser Flags (Kurzflags auch gebündelt, etwa `-fd`). */
  flagged?: { subcommand: string; flags: readonly string[] };
};

/** Feste Sperrliste: gilt vor jeder Allowlist, damit der Ziel-Branch nie angefasst wird (§2.8 Punkt 3). */
export const DENY: readonly DenyRule[] = [
  { program: 'sudo' },
  { program: 'git', options: ['-C', '--git-dir', '--work-tree'] },
  { program: 'git', subcommands: ['push', 'checkout', 'switch', 'update-ref', 'worktree'] },
  { program: 'git', guarded: { subcommand: 'config', allowedFirstArg: /^(--get|--list$|-l$)/ } },
  {
    program: 'git',
    flagged: {
      subcommand: 'branch',
      flags: ['-f', '--force', '-d', '-D', '--delete', '-m', '-M', '--move', '-c', '-C', '--copy'],
    },
  },
];

/** Globale git-Optionen, die das nächste Token als Wert verbrauchen. */
const GIT_OPTIONS_WITH_VALUE = new Set([
  '-c',
  '-C',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--config-env',
]);

/** Kinds, die auf Pfaden arbeiten, und die Wurzeln, unter denen sie gelten. */
const READ_KINDS = new Set(['read', 'search']);
const WRITE_KINDS = new Set(['edit', 'delete', 'move']);

/** Operatoren, die ein Shell-Kommando in Teilkommandos zerlegen (auch ein einzelnes `&`). */
const SPLIT = /[;&|\n\r]|`|\$\(|<\(|>\(/g;
/** Konstrukte, die sich nicht verlässlich zerlegen lassen. */
const SUBSTITUTION = /`|\$\(|<\(|>\(/;
/** Die einzigen Umleitungen, die erlaubt bleiben. */
const SAFE_REDIRECT = /\s(?:2>&1|2?>\/dev\/null)(?=\s|$|[;&|])/g;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Ordnet die Felder einer `session/request_permission` zu; wirft nie. */
export function viewOf(params: unknown): PermissionView {
  const call = isRecord(params) && isRecord(params.toolCall) ? params.toolCall : undefined;
  if (!call) return { kind: 'other', paths: [] };

  const view: PermissionView = {
    kind: typeof call.kind === 'string' ? call.kind : 'other',
    paths: [],
  };
  const rawInput = isRecord(call.rawInput) ? call.rawInput : {};
  if (typeof rawInput.command === 'string') view.command = rawInput.command;

  const paths = new Set<string>();
  if (Array.isArray(call.locations)) {
    for (const loc of call.locations)
      if (isRecord(loc) && typeof loc.path === 'string') paths.add(loc.path);
  }
  for (const key of ['file_path', 'path']) {
    const value = rawInput[key];
    if (typeof value === 'string') paths.add(value);
  }
  view.paths = [...paths];

  const name = typeof call.name === 'string' ? call.name : '';
  const meta =
    isRecord(call._meta) && isRecord(call._meta.claudeCode) ? call._meta.claudeCode : undefined;
  const metaServer = meta && isRecord(meta.mcpServer) ? meta.mcpServer.name : undefined;
  // Claude meldet MCP-Aufrufe als `other`; Name und Meta müssen sich einig sein, sonst bleibt `mcp` leer.
  if (view.kind === 'other') {
    if (typeof metaServer === 'string') {
      const prefix = `mcp__${metaServer}__`;
      if (name.startsWith(prefix) && name.length > prefix.length) {
        view.mcp = { server: metaServer, tool: name.slice(prefix.length) };
      }
    } else {
      const nameMatch = /^mcp__(.+?)__(.+)$/.exec(name);
      if (nameMatch) view.mcp = { server: nameMatch[1] ?? '', tool: nameMatch[2] ?? '' };
    }
  }
  return view;
}

/** `*` passt auf beliebige Zeichen, alles andere gilt wörtlich. */
function globMatch(pattern: string, text: string): boolean {
  const source = pattern
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('[\\s\\S]*');
  return new RegExp(`^${source}$`).test(text);
}

function matchesAny(entries: readonly string[], prefix: string, text: string): boolean {
  return entries.some((e) => e.startsWith(prefix) && globMatch(e.slice(prefix.length), text));
}

/** Zerlegt ein Kommando an den Shell-Operatoren, ohne die erlaubten Umleitungen. */
function segments(command: string): string[] {
  return command
    .replace(SAFE_REDIRECT, ' ')
    .split(SPLIT)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Normalform eines Teilkommandos: Tokens ohne Quotes, ohne `VAR=wert` und `env` vorn. */
function tokensOf(segment: string): string[] {
  const tokens = segment
    .split(/\s+/)
    .map((t) => t.replace(/['"\\()]/g, ''))
    .filter(Boolean);
  while (tokens[0] === 'env' || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0] ?? '')) tokens.shift();
  return tokens;
}

type GitCall = { options: string[]; subcommand?: string; args: string[] };

function parseGit(tokens: readonly string[]): GitCall {
  const options: string[] = [];
  let i = 1;
  while (i < tokens.length && (tokens[i] ?? '').startsWith('-')) {
    const tok = tokens[i] ?? '';
    options.push(tok.split('=')[0] ?? tok);
    i += GIT_OPTIONS_WITH_VALUE.has(tok) ? 2 : 1;
  }
  return { options, subcommand: tokens[i], args: tokens.slice(i + 1) };
}

function violates(rule: DenyRule, tokens: readonly string[]): boolean {
  if (path.basename(tokens[0] ?? '') !== rule.program) return false;
  if (!rule.options && !rule.subcommands && !rule.guarded && !rule.flagged) return true;
  const git = parseGit(tokens);
  if (rule.options?.some((o) => git.options.includes(o))) return true;
  if (rule.subcommands?.includes(git.subcommand ?? '')) return true;
  if (rule.guarded && rule.guarded.subcommand === git.subcommand) {
    return !rule.guarded.allowedFirstArg.test(git.args[0] ?? '');
  }
  if (rule.flagged && rule.flagged.subcommand === git.subcommand) {
    const flags = rule.flagged.flags;
    return git.args.some(
      (arg) =>
        flags.includes(arg) ||
        (/^-[^-]/.test(arg) && [...arg.slice(1)].some((c) => flags.includes(`-${c}`))),
    );
  }
  return false;
}

function isUnder(root: string, target: string): boolean {
  const base = root.endsWith(path.sep) ? root : root + path.sep;
  return target === root || target.startsWith(base);
}

/** Entscheidet über eine Anfrage: erst Sperrliste, dann Pfadregeln, dann die Allowlist. */
export function decide(view: PermissionView, input: AllowInput): Decision {
  const { allow, cwd, addDirs } = input;
  const command =
    view.kind === 'execute' && view.command !== undefined ? view.command.trim() : undefined;
  const parts = command === undefined ? [] : segments(command).map(tokensOf);

  if (parts.some((tokens) => DENY.some((rule) => violates(rule, tokens)))) {
    return { allow: false, reason: 'denylist' };
  }

  const roots = READ_KINDS.has(view.kind)
    ? [cwd, ...addDirs]
    : WRITE_KINDS.has(view.kind)
      ? [cwd]
      : undefined;
  if (roots) {
    const resolvedRoots = roots.map((r) => path.resolve(r));
    // Ohne erkennbaren Pfad ist eine Schreibanfrage nicht prüfbar.
    if (WRITE_KINDS.has(view.kind) && view.paths.length === 0) {
      return { allow: false, reason: 'outside_workdir' };
    }
    for (const p of view.paths) {
      if (p.startsWith('~')) return { allow: false, reason: 'outside_workdir' };
      const target = path.resolve(cwd, p);
      if (!resolvedRoots.some((r) => isUnder(r, target)))
        return { allow: false, reason: 'outside_workdir' };
    }
  }

  if (view.mcp) {
    return allow.includes(`mcp:${view.mcp.server}`)
      ? { allow: true }
      : { allow: false, reason: 'not_listed' };
  }
  if (view.kind === 'execute') {
    // Substitutionen und fremde Umleitungen lassen sich nicht verlässlich prüfen.
    const unsafe =
      command === undefined ||
      SUBSTITUTION.test(command) ||
      /[<>]/.test(command.replace(SAFE_REDIRECT, ' '));
    return !unsafe &&
      parts.length > 0 &&
      parts.every((tokens) => matchesAny(allow, 'execute:', tokens.join(' ')))
      ? { allow: true }
      : { allow: false, reason: 'not_listed' };
  }
  return allow.includes(view.kind) ? { allow: true } : { allow: false, reason: 'not_listed' };
}

/** Vorgabe ohne `allow`: dazu je `verify`-Kommando des Haupt-Repos das Kommando selbst und mit Argumenten. */
export function defaultAllow(verify: readonly string[]): string[] {
  return [
    'read',
    'search',
    'edit',
    'think',
    'execute:git *',
    'mcp:backe',
    ...verify.flatMap((c) => [`execute:${c}`, `execute:${c} *`]),
  ];
}

/** Wählt die einmalige Option; nie eine `*_always`-Option, sonst wird abgebrochen. */
export function answer(
  options: { optionId: string; kind: string }[],
  allow: boolean,
): { outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } } {
  const wanted = allow ? 'allow_once' : 'reject_once';
  const option = options.find((o) => o.kind === wanted);
  return option
    ? { outcome: { outcome: 'selected', optionId: option.optionId } }
    : { outcome: { outcome: 'cancelled' } };
}
