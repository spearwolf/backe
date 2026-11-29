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

/** Feste Sperrliste: gilt vor jeder Allowlist, damit der Ziel-Branch nie angefasst wird (§2.8 Punkt 3). */
export const DENY: readonly string[] = [
  'execute:git push*',
  'execute:git checkout*',
  'execute:git switch*',
  'execute:sudo *',
];

/** Kinds, die auf Pfaden arbeiten, und die Wurzeln, unter denen sie gelten. */
const READ_KINDS = new Set(['read', 'search']);
const WRITE_KINDS = new Set(['edit', 'delete', 'move']);

/** Operatoren, die ein Shell-Kommando in Teilkommandos zerlegen. */
const COMPOUND = /;|&&|\|\||\||`|\$\(|\n/;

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
  const nameMatch = /^mcp__(.+?)__(.+)$/.exec(name);
  const meta =
    isRecord(call._meta) && isRecord(call._meta.claudeCode) ? call._meta.claudeCode : undefined;
  const metaServer = meta && isRecord(meta.mcpServer) ? meta.mcpServer.name : undefined;
  if (typeof metaServer === 'string') {
    const prefix = `mcp__${metaServer}__`;
    view.mcp = {
      server: metaServer,
      tool: name.startsWith(prefix) ? name.slice(prefix.length) : name,
    };
  } else if (nameMatch) {
    view.mcp = { server: nameMatch[1] ?? '', tool: nameMatch[2] ?? '' };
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

function isUnder(root: string, target: string): boolean {
  const base = root.endsWith(path.sep) ? root : root + path.sep;
  return target === root || target.startsWith(base);
}

/** Entscheidet über eine Anfrage: erst Sperrliste, dann Pfadregeln, dann die Allowlist. */
export function decide(view: PermissionView, input: AllowInput): Decision {
  const { allow, cwd, addDirs } = input;
  const command =
    view.kind === 'execute' && view.command !== undefined ? view.command.trim() : undefined;

  if (command !== undefined) {
    const segments = COMPOUND.test(command)
      ? command.split(new RegExp(COMPOUND, 'g')).map((s) => s.trim())
      : [];
    if ([command, ...segments].some((c) => c && matchesAny(DENY, 'execute:', c))) {
      return { allow: false, reason: 'denylist' };
    }
  }

  const roots = READ_KINDS.has(view.kind)
    ? [cwd, ...addDirs]
    : WRITE_KINDS.has(view.kind)
      ? [cwd]
      : undefined;
  if (roots) {
    const resolvedRoots = roots.map((r) => path.resolve(r));
    for (const p of view.paths) {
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
    if (command === undefined) return { allow: false, reason: 'not_listed' };
    // Eine Substitution lässt sich nicht verlässlich zerlegen und wird abgelehnt.
    if (/`|\$\(/.test(command)) return { allow: false, reason: 'not_listed' };
    const parts = command
      .split(new RegExp(COMPOUND, 'g'))
      .map((s) => s.trim())
      .filter(Boolean);
    return parts.length > 0 && parts.every((c) => matchesAny(allow, 'execute:', c))
      ? { allow: true }
      : { allow: false, reason: 'not_listed' };
  }
  return allow.includes(view.kind) ? { allow: true } : { allow: false, reason: 'not_listed' };
}

/** Vorgabe ohne `allow`: dazu je `verify`-Kommando des Haupt-Repos ein Präfix-Eintrag. */
export function defaultAllow(verify: readonly string[]): string[] {
  return [
    'read',
    'search',
    'edit',
    'think',
    'execute:git *',
    'mcp:backe',
    ...verify.map((c) => `execute:${c}*`),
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
