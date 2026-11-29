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
  /** Subkommando, gesperrt bei einem dieser Flags (Kurzflags auch gebündelt, Langflags auch abgekürzt). */
  flagged?: { subcommand: string; flags: readonly string[]; valueFlags?: readonly string[] };
  /** Subkommandos, gesperrt, sobald ein Argument einen Doppelpunkt enthält (Refspec, schreibt Refs). */
  refspecs?: readonly string[];
};

/** Feste Sperrliste: gilt vor jeder Allowlist, damit der Ziel-Branch nie angefasst wird (§2.8 Punkt 3). */
export const DENY: readonly DenyRule[] = [
  { program: 'sudo' },
  { program: 'git', options: ['-C', '--git-dir', '--work-tree'] },
  {
    program: 'git',
    subcommands: ['push', 'checkout', 'switch', 'update-ref', 'symbolic-ref', 'send-pack'],
  },
  { program: 'git', guarded: { subcommand: 'worktree', allowedFirstArg: /^list$/ } },
  {
    program: 'git',
    guarded: { subcommand: 'config', allowedFirstArg: /^(get$|list$|--get|--list$|-l$)/ },
  },
  {
    program: 'git',
    flagged: {
      subcommand: 'branch',
      flags: ['-f', '--force', '-d', '-D', '--delete', '-m', '-M', '--move', '-c', '-C', '--copy'],
      valueFlags: [
        '--sort',
        '--format',
        '--contains',
        '--no-contains',
        '--merged',
        '--no-merged',
        '--points-at',
      ],
    },
  },
  { program: 'git', refspecs: ['fetch', 'pull'] },
];

/** Umgebungsvariablen, die git auf andere Verzeichnisse, Konfigurationen oder Programme umlenken. */
const DENY_ENV =
  /^(GIT_DIR|GIT_WORK_TREE|GIT_COMMON_DIR|GIT_INDEX_FILE|GIT_EXEC_PATH|GIT_CONFIG.*)$/;
/** Umgebungsvariablen, die beliebige Programme unterschieben können. */
const UNSAFE_ENV = /^(PATH|LD_.*|NODE_OPTIONS)$/;

/** Scope-Flags von `git config`, die das lesende Muster nicht ändern. */
const CONFIG_SCOPES = new Set(['--global', '--local', '--system', '--worktree']);

/** Globale git-Optionen ohne Wert. */
const GIT_FLAGS = new Set([
  '-p',
  '-P',
  '--paginate',
  '--no-pager',
  '--bare',
  '--no-replace-objects',
  '--literal-pathspecs',
  '--glob-pathspecs',
  '--noglob-pathspecs',
  '--icase-pathspecs',
  '--no-optional-locks',
  '--no-advice',
  '--exec-path',
]);
/** Globale git-Optionen mit Wert (getrennt oder als `--name=wert`). */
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

/** Wie `SAFE_REDIRECT`, aber unmittelbar hinter einem Wort (`git status>/dev/null`). */
const SAFE_REDIRECT_IN_TOKEN = /^>[ \t]*\/dev\/null(?=\s|$|[;&|])/;
/** Die einzigen Umleitungen, die erlaubt bleiben; steht am Tokenanfang. */
const SAFE_REDIRECT = /^(?:[12]?>[ \t]*\/dev\/null|&>[ \t]*\/dev\/null|2>&1)(?=\s|$|[;&|])/;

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
  paths.delete('');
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

/** Ein Teilkommando in Normalform: Tokens ohne Quotes, ohne `env` und `VAR=wert` vorn. */
type Part = { tokens: string[]; assignments: string[]; unsafe: boolean };
type Parsed = { parts: Part[]; unsafe: boolean };

function finishPart(tokens: string[]): Part {
  const assignments: string[] = [];
  let unsafe = false;
  let afterEnv = false;
  let optionsDone = false;
  for (;;) {
    const first = tokens[0] ?? '';
    const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(first);
    if (first === 'env' && !afterEnv) afterEnv = true;
    else if (afterEnv && !optionsDone && first === '--') optionsDone = true;
    else if (afterEnv && !optionsDone && (first === '-i' || first === '--ignore-environment')) {
      // keine Wirkung auf das Programm
    } else if (afterEnv && !optionsDone && first === '-u') tokens.shift();
    else if (afterEnv && !optionsDone && first.startsWith('-')) {
      // Andere Optionen (etwa `--chdir`, `-C`) ändern Verzeichnis oder Programm.
      unsafe = true;
      break;
    } else if (assignment) assignments.push(assignment[1] ?? '');
    else break;
    tokens.shift();
  }
  return { tokens, assignments, unsafe };
}

/**
 * Zerlegt ein Kommando quote-bewusst an `;`, `&`, `|` und Zeilenumbrüchen. In einfachen Quotes ist
 * alles wörtlich, in doppelten alles außer Substitutionen. `unsafe` meldet, was sich nicht
 * verlässlich prüfen lässt: Substitutionen, Klammern, Umleitungen außer den erlaubten, offene Quotes.
 */
function parse(command: string): Parsed {
  const parts: Part[] = [];
  let tokens: string[] = [];
  let cur = '';
  let inToken = false;
  let unsafe = false;
  let quote: '"' | "'" | undefined;

  const endToken = () => {
    if (inToken) tokens.push(cur);
    cur = '';
    inToken = false;
  };
  const endSegment = () => {
    endToken();
    if (tokens.length > 0) parts.push(finishPart(tokens));
    tokens = [];
  };

  let i = 0;
  while (i < command.length) {
    const c = command.charAt(i);
    const rest = command.slice(i);
    if (quote === "'") {
      if (c === "'") quote = undefined;
      else cur += c;
      i++;
      continue;
    }
    if (!quote && c === '$' && /^\$['"]/.test(rest)) {
      // ANSI-C- und Locale-Quoting kodieren Zeichen, die der Scanner nicht auflöst.
      unsafe = true;
      i++;
      continue;
    }
    const substitution = c === '`' || rest.startsWith('$(') || (!quote && /^[<>]\(/.test(rest));
    if (substitution) {
      // Der Inhalt zählt als eigenes Teilkommando, damit die Sperrliste ihn sieht.
      unsafe = true;
      endSegment();
      quote = undefined;
      i += c === '`' ? 1 : 2;
      continue;
    }
    if (quote === '"') {
      if (c === '\\' && i + 1 < command.length) {
        if (command.charAt(i + 1) !== '\n') cur += command.charAt(i + 1);
        i += 2;
        continue;
      }
      if (c === '"') quote = undefined;
      else cur += c;
      i++;
      continue;
    }
    {
      const redirect = (inToken ? SAFE_REDIRECT_IN_TOKEN : SAFE_REDIRECT).exec(rest);
      if (redirect) {
        i += redirect[0].length;
        continue;
      }
    }
    if (c === '\\') {
      const next = command.charAt(i + 1);
      if (next === '\n') {
        // Zeilenfortsetzung: beide Zeichen entfallen, das Token läuft weiter.
      } else if (next) {
        cur += next;
        inToken = true;
      }
      i += 2;
    } else if (c === "'" || c === '"') {
      quote = c;
      inToken = true;
      i++;
    } else if (c === '\n' || c === '\r' || c === ';' || c === '&' || c === '|') {
      endSegment();
      i++;
    } else if (/[<>(){}]/.test(c)) {
      unsafe = true;
      endToken();
      i++;
    } else if (/\s/.test(c)) {
      endToken();
      i++;
    } else {
      cur += c;
      inToken = true;
      i++;
    }
  }
  if (quote) unsafe = true;
  endSegment();
  return { parts, unsafe };
}

type GitCall = { options: string[]; configKeys: string[]; subcommand?: string; args: string[] };

/** Liest die globalen Optionen vor dem Subkommando; eine unbekannte Option meldet `unknown`. */
function parseGit(tokens: readonly string[]): GitCall & { unknown: boolean } {
  const options: string[] = [];
  const configKeys: string[] = [];
  let unknown = false;
  let i = 1;
  while (i < tokens.length && (tokens[i] ?? '').startsWith('-')) {
    const tok = tokens[i] ?? '';
    const name = tok.split('=')[0] ?? tok;
    options.push(name);
    if (GIT_OPTIONS_WITH_VALUE.has(name)) {
      const value = tok.includes('=') ? tok.slice(name.length + 1) : (tokens[i + 1] ?? '');
      if (name === '-c' || name === '--config-env') configKeys.push(value);
      i += tok.includes('=') ? 1 : 2;
    } else {
      if (!GIT_FLAGS.has(tok)) unknown = true;
      i++;
    }
  }
  return { options, configKeys, unknown, subcommand: tokens[i], args: tokens.slice(i + 1) };
}

function hasFlag(
  args: readonly string[],
  flags: readonly string[],
  valueFlags: readonly string[] = [],
): boolean {
  const long = flags.filter((f) => f.startsWith('--'));
  // Der Wert eines Flags wie `--sort -committerdate` ist kein Flag.
  const checked = args.filter((_, i) => !valueFlags.includes(args[i - 1] ?? ''));
  return checked.some((arg) => {
    if (flags.includes(arg)) return true;
    if (arg.startsWith('--')) {
      const name = arg.split('=')[0] ?? arg;
      return name.length >= 3 && long.some((f) => f.startsWith(name));
    }
    return /^-[^-]/.test(arg) && [...arg.slice(1)].some((c) => flags.includes(`-${c}`));
  });
}

function violates(rule: DenyRule, tokens: readonly string[]): boolean {
  if (path.basename(tokens[0] ?? '') !== rule.program) return false;
  if (!rule.options && !rule.subcommands && !rule.guarded && !rule.flagged && !rule.refspecs) {
    return true;
  }
  const git = parseGit(tokens);
  // Unbekannte globale Optionen können Verzeichnisse oder Programme umlenken: fail-closed.
  if (
    git.unknown ||
    git.configKeys.some((k) => /^(alias\.|include\.|includeif\.|core\.hookspath)/i.test(k))
  )
    return true;
  if (rule.options?.some((o) => git.options.includes(o))) return true;
  if (rule.subcommands?.includes(git.subcommand ?? '')) return true;
  if (rule.guarded && rule.guarded.subcommand === git.subcommand) {
    const first = git.args.find((a) => !CONFIG_SCOPES.has(a)) ?? '';
    return !rule.guarded.allowedFirstArg.test(first);
  }
  if (rule.refspecs?.includes(git.subcommand ?? '') && git.args.some((a) => a.includes(':'))) {
    return true;
  }
  return (
    !!rule.flagged &&
    rule.flagged.subcommand === git.subcommand &&
    hasFlag(git.args, rule.flagged.flags, rule.flagged.valueFlags)
  );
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
  const parsed = command === undefined ? { parts: [], unsafe: true } : parse(command);

  const denied = parsed.parts.some(
    (part) =>
      part.assignments.some((a) => DENY_ENV.test(a)) ||
      DENY.some((rule) => violates(rule, part.tokens)),
  );
  if (denied) return { allow: false, reason: 'denylist' };

  const roots = READ_KINDS.has(view.kind)
    ? [cwd, ...addDirs]
    : WRITE_KINDS.has(view.kind)
      ? [cwd]
      : undefined;
  if (roots) {
    const resolvedRoots = roots.map((r) => path.resolve(r));
    // Ohne erkennbaren Pfad ist eine Schreibanfrage nicht prüfbar.
    if (WRITE_KINDS.has(view.kind) && !view.paths.some(Boolean)) {
      return { allow: false, reason: 'outside_workdir' };
    }
    for (const p of view.paths.filter(Boolean)) {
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
    const listed =
      !parsed.unsafe &&
      parsed.parts.length > 0 &&
      parsed.parts.every(
        (part) =>
          part.tokens.length > 0 &&
          !part.unsafe &&
          !part.assignments.some((a) => UNSAFE_ENV.test(a)) &&
          matchesAny(allow, 'execute:', part.tokens.join(' ')),
      );
    return listed ? { allow: true } : { allow: false, reason: 'not_listed' };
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
