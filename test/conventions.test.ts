import { readdir, readFile } from 'node:fs/promises';
import { builtinModules } from 'node:module';
import { join, posix, relative, sep } from 'node:path';
import { z } from 'zod';
import type { CliIo } from '../src/cli/io.ts';
import { buildProgram } from '../src/cli/run.ts';
import { CATALOG_TEXTS } from '../src/i18n/catalog.ts';
import * as backlogTexts from '../src/loop/backlog-texts.ts';
import type { OrderReport } from '../src/loop/order-end.ts';
import { m as workflowMessages } from '../src/loop/workflows.messages.ts';
import type { HoldReason } from '../src/loop/workflows.ts';
import { TOOLS } from '../src/tools/catalog.ts';
import { findGermanLiterals, germanVocabulary } from './helpers/german-literals.ts';
import {
  allImports,
  dynamicImports,
  runtimeImports,
  WEB_ENTRIES,
  webClosure,
  webOffenses,
} from './helpers/web-closure.ts';

const SRC = join(import.meta.dirname, '..', 'src');
/**
 * Grenze des Tests: Er sucht zeilenweise nach einem einzeiligen `"${…}"`. Ein Wert, der über
 * mehrere Zeilen läuft, oder gerade Anführungszeichen um etwas anderes als eine Interpolation
 * (etwa eine Konstante) bleiben ungeprüft.
 */
const STRAIGHT_QUOTED_VALUE = /"\$\{[^}]+\}"/;

/** Dateien, in denen `"${…}"` gewollt ist, mit dem Grund. */
const ALLOWED: Record<string, string> = {
  'store/frontmatter.messages.ts':
    'der Hinweis zeigt buchstäblich, wie ein Zahlenwert in YAML mit Anführungszeichen zu schreiben ist',
  'loop/merge/revert-message.ts':
    'die Commit-Message eines Revert-Jobs folgt der Form von git revert: Revert "<Titel>" (backstube.md §2.6.5)',
  'loop/ask.ts':
    'Fortsetzungs- und Veto-Prompt zitieren Frage und Labels wörtlich, fest englisch, wie rueckfragen.md §2.5 und §2.7 es vorgeben',
};

async function sources(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...(await sources(path)));
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) found.push(path);
  }
  return found;
}

test('messages quote values with »…«, not "…"', async () => {
  const hits: string[] = [];
  for (const file of await sources(SRC)) {
    const rel = file.slice(SRC.length + 1);
    if (rel in ALLOWED) continue;
    const lines = (await readFile(file, 'utf8')).split('\n');
    for (const [i, line] of lines.entries()) {
      if (STRAIGHT_QUOTED_VALUE.test(line)) hits.push(`${rel}:${i + 1}: ${line.trim()}`);
    }
  }
  expect(hits).toEqual([]);
});

const GOLDEN = join(import.meta.dirname, 'e2e', 'golden');
const CAMEL_CASE = /[a-z][A-Z]/;

/** Pfade aller Objekt-Keys in `value`, die camelCase sind (`user.canWrite`). */
function camelKeys(value: unknown, at: string): string[] {
  if (Array.isArray(value)) return value.flatMap((v, i) => camelKeys(v, `${at}[${i}]`));
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([k, v]) => [
    ...(CAMEL_CASE.test(k) ? [`${at}.${k}`] : []),
    ...camelKeys(v, `${at}.${k}`),
  ]);
}

test('CLI JSON keys are snake_case in every golden file', async () => {
  const files = (await readdir(GOLDEN)).filter((f) => f.endsWith('.json'));
  expect(files.length).toBeGreaterThan(0);
  const hits: string[] = [];
  for (const file of files) {
    const text = await readFile(join(GOLDEN, file), 'utf8');
    for (const line of text.split('\n').filter((l) => l.trim() !== '')) {
      hits.push(...camelKeys(JSON.parse(line), file));
    }
  }
  expect(hits).toEqual([]);
});

/** Schichten unter den Adaptern und der MCP-Adapter selbst: stdout gehört dort dem Protokoll. */
const QUIET_LAYERS = ['core', 'store', 'context', 'git', 'ops', 'services', 'tools', 'mcp', 'ui'];
/** Zeilenweise: `process.stdout` und jede `console`-Methode, die nach stdout schreibt. */
const STDOUT_WRITE =
  /process\.stdout|console\.(log|info|debug|dir|dirxml|table|group|groupCollapsed|count|timeLog|timeEnd)\b/;
/** Über die ganze Datei, auch mehrzeilig: `stdout` aus `node:process` importiert. */
const STDOUT_IMPORT = /import\s*\{[^}]*\bstdout\b[^}]*\}\s*from\s*['"](node:)?process['"]/;

/** Fundstellen in einer Quelldatei, je `datei:zeile: text`. */
function stdoutWrites(rel: string, text: string): string[] {
  const hits: string[] = [];
  const lines = text.split('\n');
  for (const [i, line] of lines.entries()) {
    if (STDOUT_WRITE.test(line)) hits.push(`${rel}:${i + 1}: ${line.trim()}`);
  }
  const imported = STDOUT_IMPORT.exec(text);
  if (imported !== null) {
    const line = text.slice(0, imported.index).split('\n').length;
    hits.push(`${rel}:${line}: ${imported[0].replace(/\s+/g, ' ')}`);
  }
  return hits;
}

test('the stdout check catches every form it names', () => {
  const caught = [
    'process.stdout.write(x);',
    'console.log(x);',
    'console.dir(x);',
    'console.table(rows);',
    "import { stdout } from 'node:process';",
    "import { argv, stdout as out } from 'process';",
    "import {\n  env,\n  stdout,\n} from 'node:process';",
  ];
  for (const text of caught) expect(stdoutWrites('x.ts', text), text).toHaveLength(1);
  const allowed = [
    'console.error(x);',
    'console.warn(x);',
    "import { stderr } from 'node:process';",
    "import { stdout } from './io.ts';",
  ];
  for (const text of allowed) expect(stdoutWrites('x.ts', text), text).toEqual([]);
});

test('no layer below the adapters writes to stdout', async () => {
  const hits: string[] = [];
  for (const layer of QUIET_LAYERS) {
    for (const file of await sources(join(SRC, layer))) {
      hits.push(...stdoutWrites(file.slice(SRC.length + 1), await readFile(file, 'utf8')));
    }
  }
  expect(hits).toEqual([]);
});

test('flag names are not quoted', async () => {
  const hits: string[] = [];
  for (const file of await sources(SRC)) {
    const lines = (await readFile(file, 'utf8')).split('\n');
    for (const [i, line] of lines.entries()) {
      // Deutsch »--x«, Englisch '--x' (nur in Katalogen; im Code sind '--x' gewöhnliche Literale).
      // Ein Text, der mit einem Flag beginnt (`'--force gehört zu --purge'`), zitiert es nicht:
      // gesucht ist das Flag direkt zwischen den Anführungszeichen.
      const quoted =
        line.includes('»--') || (file.endsWith('.messages.ts') && /'--[\w-]+'/.test(line));
      if (quoted) hits.push(`${file.slice(SRC.length + 1)}:${i + 1}: ${line.trim()}`);
    }
  }
  expect(hits).toEqual([]);
});

/**
 * Gewollter deutscher Text außerhalb eines Katalogs: ein Treffer ist erlaubt, wenn seine Zeile
 * `text` enthält. Je Eintrag mit Grund.
 */
const GERMAN_ALLOWED: { file: string; text: string; reason: string }[] = [
  {
    file: 'loop/db/schema.ts',
    text: '-- ',
    reason: 'SQL-Kommentare des DDL, das wörtlich aus backstube.md §2.9.1 stammt; kein Nutzertext',
  },
  {
    file: 'ops/delete-op.ts',
    text: 'Blocker ',
    reason:
      'Transition-Kommentar: Backlog-Inhalt, muss beim Replay auf jedem Rechner gleich entstehen',
  },
  {
    file: 'services/write.ts',
    text: 'manual: ',
    reason: 'Commit-Subject: Backlog-Inhalt, muss beim Replay auf jedem Rechner gleich entstehen',
  },
  {
    file: 'services/resign.ts',
    text: 'manual: ',
    reason: 'Commit-Subject: Backlog-Inhalt, muss beim Replay auf jedem Rechner gleich entstehen',
  },
  {
    file: 'loop/backlog-texts.ts',
    text: "'Spec und Pläne'",
    reason: 'Commit-Titel des Doku-Jobs, wörtlich aus backstube.md §2.5.5; locale-unabhängig',
  },
  ...['entwurf', 'gebaut', 'verworfen'].map((status) => ({
    file: 'loop/proposal.ts',
    text: `'${status}'`,
    reason: 'Status im Kopf eines Proposals (backstube.md §2.5.7); Vergleichswert, kein Nutzertext',
  })),
];

/** Alle Kataloge unter `src`, geladen aus ihren `*.messages.ts`. */
async function loadCatalogs(): Promise<Parameters<typeof germanVocabulary>[0]> {
  const catalogs: Parameters<typeof germanVocabulary>[0][number][] = [];
  for (const file of await sources(SRC)) {
    if (!file.endsWith('.messages.ts')) continue;
    const mod = (await import(file)) as { m?: Record<symbol, never> };
    const texts = mod.m?.[CATALOG_TEXTS as symbol];
    if (texts !== undefined) catalogs.push(texts);
  }
  return catalogs;
}

test('the German-literal check ignores comments and catches literals', () => {
  const text = [
    '// Datei fehlt',
    '/** Zeile',
    ' * nicht */',
    "const a = 'ok'; // ungültig",
    'throw new Error(`Datei fehlt`);',
    "const b = 'Grüße';",
    "const url = 'https://example.org'; const c = 'keine';",
  ].join('\n');
  expect(findGermanLiterals('x.ts', text)).toEqual([
    'x.ts:5: throw new Error(`Datei fehlt`);',
    "x.ts:6: const b = 'Grüße';",
    "x.ts:7: const url = 'https://example.org'; const c = 'keine';",
  ]);
});

test('the German vocabulary derives from the catalogs', () => {
  const vocabulary = germanVocabulary([
    {
      en: { a: 'Not found', b: (n: string) => `Missing ${n}` },
      de: { a: 'Nicht gefunden', b: (n: string) => `Fehlt ${n}`, c: 'gefunden' },
    },
  ]);
  expect([...vocabulary].sort()).toEqual(['fehlt', 'gefunden', 'nicht']);
  expect(findGermanLiterals('x.ts', "throw new Error('Wurde gefunden');", vocabulary)).toHaveLength(
    1,
  );
  expect(findGermanLiterals('x.ts', "throw new Error('Found it');", vocabulary)).toEqual([]);
});

test('user-facing literals live in *.messages.ts', async () => {
  const vocabulary = germanVocabulary(await loadCatalogs());
  const hits: string[] = [];
  for (const file of await sources(SRC)) {
    const rel = file.slice(SRC.length + 1);
    if (rel.endsWith('.messages.ts') || rel.startsWith('i18n/')) continue;
    const allowed = GERMAN_ALLOWED.filter((a) => a.file === rel);
    for (const hit of findGermanLiterals(rel, await readFile(file, 'utf8'), vocabulary)) {
      if (!allowed.some((a) => hit.includes(a.text))) hits.push(hit);
    }
  }
  expect(hits).toEqual([]);
});

test('the web closure check catches every form it names', () => {
  const offenses = (text: string) => webOffenses('x.ts', { imports: runtimeImports(text), text });
  const caught = [
    "import { readFile } from 'node:fs/promises';",
    "import x from 'node:os';",
    "export { parse } from 'yaml';",
    "import {\n  a,\n  b,\n} from 'jsonc-parser';",
    "import 'node:crypto';",
    'const b = Buffer.from(s);',
    'const v = process.env.X;',
    'const w = globalThis.process.env.X;',
  ];
  for (const text of caught) expect(offenses(text), text).toHaveLength(1);
  const allowed = [
    "import type { Stats } from 'node:fs';",
    "export type { Env } from 'node:process';",
    "import { z } from 'zod';",
    "import { m } from './x.messages.ts';",
    'const env = globalThis.process?.env ?? {};',
    '// Buffer und process im Kommentar',
    '/** liest process.env nicht */',
  ];
  for (const text of allowed) expect(offenses(text), text).toEqual([]);
});

test('the web closure imports nothing from node', async () => {
  const files = await webClosure(WEB_ENTRIES);
  expect(files.size).toBeGreaterThan(WEB_ENTRIES.length);
  expect([...files].flatMap(([rel, f]) => webOffenses(rel, f))).toEqual([]);
});

/**
 * Relative Importe einer Quelldatei, auch `import type`, aufgelöst zu Pfaden relativ zu `src` (mit
 * `/`). Grenze: Statische `import`/`export … from` erkennt sie, ein dynamisches `import(…)` und
 * `require(…)` nicht; ein solcher Import an einer Schichtgrenze bliebe ungeprüft.
 */
function resolvedImports(rel: string, text: string): string[] {
  const dir = posix.dirname(rel);
  return allImports(text)
    .filter((spec) => spec.startsWith('.'))
    .map((spec) => posix.normalize(posix.join(dir, spec)));
}

/** Schichtenregel der Adapter: die verbotenen Ziele einer Quelldatei (Pfad relativ zu `src`). */
function forbiddenAdapterImports(rel: string, text: string): string[] {
  const forbidden = (target: string): boolean => {
    const into = (layer: string) => target === layer || target.startsWith(`${layer}/`);
    if (rel.startsWith('ui/')) return into('cli') || into('mcp');
    if (rel.startsWith('mcp/')) return into('ui') || into('cli');
    if (rel.startsWith('cli/')) return into('ui') && rel !== 'cli/commands/ui.ts';
    return false;
  };
  return resolvedImports(rel, text)
    .filter(forbidden)
    .map((target) => `${rel}: ${target}`);
}

test('the adapter layer check catches every form it names', () => {
  expect(
    resolvedImports(
      'ui/a.ts',
      [
        "import { x } from '../cli/x.ts';",
        "import type { T } from '../mcp/t.ts';",
        "export { y } from './sub/y.ts';",
        "export type { Z } from '../ui/z.ts';",
        "import {\n  a,\n  b,\n} from '../cli/multi.ts';",
        "import 'node:fs';",
        "import { z } from 'zod';",
      ].join('\n'),
    ),
  ).toEqual(['cli/x.ts', 'mcp/t.ts', 'ui/sub/y.ts', 'ui/z.ts', 'cli/multi.ts']);
  // relativ zur importierenden Datei: dasselbe Literal trifft je nach Ort ein anderes Ziel
  expect(resolvedImports('cli/commands/ui.ts', "import { s } from '../../ui/s.ts';")).toEqual([
    'ui/s.ts',
  ]);
  expect(resolvedImports('ui/sub/a.ts', "import { s } from '../../cli/s.ts';")).toEqual([
    'cli/s.ts',
  ]);
  const flagged = (rel: string, text: string) => forbiddenAdapterImports(rel, text);
  expect(flagged('ui/a.ts', "import type { T } from '../cli/t.ts';")).toHaveLength(1);
  expect(flagged('ui/a.ts', "import { T } from '../tools/t.ts';")).toEqual([]);
  expect(flagged('mcp/a.ts', "export { T } from '../ui/t.ts';")).toHaveLength(1);
  expect(flagged('cli/commands/x.ts', "import { T } from '../../ui/t.ts';")).toHaveLength(1);
  expect(flagged('cli/commands/ui.ts', "import { T } from '../../ui/t.ts';")).toEqual([]);
  // Die Schicht ist ein ganzes Pfadsegment: `cliff/` ist nicht `cli/`, `uix/` nicht `ui/`.
  expect(resolvedImports('ui/a.ts', "import { x } from '../cliff/x.ts';")).toEqual(['cliff/x.ts']);
  expect(flagged('ui/a.ts', "import { x } from '../cliff/x.ts';")).toEqual([]);
  expect(flagged('mcp/a.ts', "import { x } from '../uix/x.ts';")).toEqual([]);
});

test('adapters import each other only through the ui command', async () => {
  const hits: string[] = [];
  for (const file of await sources(SRC)) {
    const rel = relative(SRC, file).split(sep).join('/');
    hits.push(...forbiddenAdapterImports(rel, await readFile(file, 'utf8')));
  }
  expect(hits).toEqual([]);
});

/** Schichtenregel der Backstube: Laufzeit-Importe aus `src/loop/` dürfen nur hierhin zeigen. */
const LOOP_LAYERS = ['services', 'git', 'context', 'core', 'i18n'];
const RUNTIME_DEPENDENCIES = Object.keys(
  JSON.parse(await readFile(join(import.meta.dirname, '..', 'package.json'), 'utf8')).dependencies,
);

/** Verbotene Laufzeit-Importe einer Quelldatei (Pfad relativ zu `src`); `import type` zählt nicht. */
function forbiddenLoopImports(rel: string, text: string): string[] {
  if (!rel.startsWith('loop/')) return [];
  const dir = posix.dirname(rel);
  return runtimeImports(text)
    .filter((spec) => {
      if (spec.startsWith('node:') || builtinModules.includes(spec)) return false;
      if (!spec.startsWith('.')) {
        return !RUNTIME_DEPENDENCIES.some((dep) => spec === dep || spec.startsWith(`${dep}/`));
      }
      const target = posix.normalize(posix.join(dir, spec));
      if (target.startsWith('loop/') || target.endsWith('package.json')) return false;
      return !LOOP_LAYERS.some((layer) => target.startsWith(`${layer}/`));
    })
    .map((spec) => `${rel}: ${spec}`);
}

test('the loop layer check catches every form it names', () => {
  const flagged = (rel: string, text: string) => forbiddenLoopImports(rel, text);
  expect(flagged('loop/a.ts', "import { x } from '../store/x.ts';")).toHaveLength(1);
  expect(flagged('loop/a.ts', "export { x } from '../ops/x.ts';")).toHaveLength(1);
  expect(flagged('loop/db/a.ts', "import { x } from '../../cli/x.ts';")).toHaveLength(1);
  expect(flagged('loop/a.ts', "import { x } from 'vitest';")).toHaveLength(1);
  expect(flagged('loop/a.ts', "import type { T } from '../store/x.ts';")).toEqual([]);
  expect(flagged('loop/a.ts', "import { x } from '../services/x.ts';")).toEqual([]);
  expect(flagged('loop/db/a.ts', "import { x } from '../../core/x.ts';")).toEqual([]);
  expect(flagged('loop/a.ts', "import { x } from './db/x.ts';")).toEqual([]);
  expect(flagged('loop/a.ts', "import { DatabaseSync } from 'node:sqlite';")).toEqual([]);
  expect(flagged('loop/a.ts', "import { z } from 'zod';")).toEqual([]);
  expect(flagged('store/a.ts', "import { x } from '../ops/x.ts';")).toEqual([]);
});

test('src/loop imports at runtime only services, git, context, core, i18n', async () => {
  const hits: string[] = [];
  for (const file of await sources(SRC)) {
    const rel = relative(SRC, file).split(sep).join('/');
    hits.push(...forbiddenLoopImports(rel, await readFile(file, 'utf8')));
  }
  expect(hits).toEqual([]);
});

const WEB_SRC = join(import.meta.dirname, '..', 'web', 'src');

/** Quelltext unter `web/src/`, auch Skripte in reinem JavaScript; Tests nicht. */
const isWebSource = (name: string) => /\.(?:tsx?|m?js)$/.test(name) && !/\.test\./.test(name);

/** Quelldateien unter `web/src/` ohne Tests, Pfade relativ zum Repo mit `/`. */
async function webSources(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...(await webSources(path)));
    else if (isWebSource(entry.name)) found.push(path);
  }
  return found;
}

// Module von Node gibt es auch ohne `node:` (`'fs'`, `'path/posix'`); im Browser fehlen sie so oder so.
const NODE_BUILTINS = new Set(builtinModules.map((s) => s.replace(/^node:/, '')));
const isNodeBuiltin = (s: string) =>
  s.startsWith('node:') || NODE_BUILTINS.has(s) || NODE_BUILTINS.has(s.split('/')[0] as string);

/**
 * Verstöße einer Datei unter `web/src/` (`rel` relativ zum Repo): ein Laufzeit-Import per
 * `@backe/…` außerhalb der reinen Hülle (Schlüssel wie `src/core/ids.ts`), statisch oder
 * dynamisch; jeder Import eines Node-Moduls, mit `node:` oder ohne, auch als Typ; jeder relative Import, der aus `web/src/`
 * hinausführt, auch als Typ: `src/` erreicht der Client nur über `@backe/…`, sonst sähe die
 * Hüllenprüfung den Import nicht.
 */
function webSourceOffenses(rel: string, text: string, closure: ReadonlySet<string>): string[] {
  const dynamic = dynamicImports(text);
  const everything = [...allImports(text), ...dynamic];
  const outsideClosure = (s: string) =>
    s.startsWith('@backe/') && !closure.has(`src/${s.slice('@backe/'.length)}`);
  const leavesWebSrc = (s: string) =>
    s.startsWith('.') && !posix.join(posix.dirname(rel), s).startsWith('web/src/');
  return [
    ...[...runtimeImports(text), ...dynamic].filter(outsideClosure),
    ...everything.filter((s) => isNodeBuiltin(s) || leavesWebSrc(s)),
  ].map((s) => `${rel}: import ${s}`);
}

test('web sources import only the pure closure from src', async () => {
  const closure = new Set((await webClosure(WEB_ENTRIES)).keys());
  const flagged = (text: string) => webSourceOffenses('web/src/x.ts', text, closure);
  expect(flagged("import { openSnapshot } from '@backe/services/read.ts';")).toHaveLength(1);
  expect(flagged("import type { Stats } from 'node:fs';")).toHaveLength(1);
  expect(flagged("import { readFile } from 'node:fs/promises';")).toHaveLength(1);
  expect(flagged("import type { Ctx } from '@backe/services/read.ts';")).toEqual([]);
  expect(flagged("import { catalog } from '@backe/i18n/catalog.ts';")).toEqual([]);
  expect(flagged("import { cn } from '@/lib/utils';")).toEqual([]);
  // `src/` nur per Alias: ein relativer Weg dorthin umginge die Hüllenprüfung, auch als Typ.
  expect(flagged("import { openSnapshot } from '../../src/services/read.ts';")).toHaveLength(1);
  expect(flagged("import type { IssueId } from '../../src/core/ids.ts';")).toHaveLength(1);
  const nested = (text: string) => webSourceOffenses('web/src/lib/y.ts', text, closure);
  expect(nested("import { a } from './a.ts';")).toEqual([]);
  expect(nested("import { b } from '../data/b.ts';")).toEqual([]);
  expect(nested("import { c } from '../../public/c.ts';")).toHaveLength(1);
  // dynamische Importe zählen wie statische
  expect(flagged("const m = await import('@backe/services/read.ts');")).toHaveLength(1);
  expect(flagged('const m = await import(`@backe/services/read.ts`);')).toHaveLength(1);
  expect(flagged("const fs = await import('node:fs');")).toHaveLength(1);
  expect(flagged("const r = await import('../../src/core/ids.ts');")).toHaveLength(1);
  expect(flagged("const ids = await import('@backe/core/ids.ts');")).toEqual([]);
  expect(flagged("// import('node:fs') im Kommentar")).toEqual([]);
  // Node-Module ohne `node:` zählen genauso, auch als Typ und dynamisch.
  expect(flagged("import { readFileSync } from 'fs';")).toHaveLength(1);
  expect(flagged("import { join } from 'path';")).toHaveLength(1);
  expect(flagged("import { posix } from 'path/posix';")).toHaveLength(1);
  expect(flagged("import type { Stats } from 'fs';")).toHaveLength(1);
  expect(flagged("const fs = await import('fs/promises');")).toHaveLength(1);
  expect(flagged("import { z } from 'zod';")).toEqual([]);
  expect(flagged("import { useState } from 'react';")).toEqual([]);
  expect(flagged("import { X } from 'lucide-react';")).toEqual([]);
  expect(isWebSource('theme.js')).toBe(true);
  expect(isWebSource('worker.mjs')).toBe(true);
  expect(isWebSource('App.tsx')).toBe(true);
  expect(isWebSource('App.test.tsx')).toBe(false);
  expect(isWebSource('styles.css')).toBe(false);

  const files = await webSources(WEB_SRC);
  expect(files.length).toBeGreaterThan(0);
  const hits: string[] = [];
  for (const file of files) {
    const rel = relative(join(SRC, '..'), file).split(sep).join('/');
    hits.push(...webSourceOffenses(rel, await readFile(file, 'utf8'), closure));
  }
  expect(hits).toEqual([]);
});

/** Die Unterbefehle von `backe repo`, wie das Programm sie registriert; gebaut wird es ohne Ausgabe. */
const REPO_SUBCOMMANDS =
  buildProgram({ io: {} as CliIo, stdin: { taken: false }, state: {} })
    .commands.find((c) => c.name() === 'repo')
    ?.commands.map((c) => c.name()) ?? [];

/**
 * Erlaubte Formen, in denen »repo« in einem Text vorkommt; sie werden vor der Suche entfernt.
 * Ohne `i`-Flag: Groß- und Kleinschreibung gehören zur Form. Alles darunter außer den Begriffen
 * ist ein Bezeichner, keine Prosa.
 */
const REPO_ALLOWED_FORMS = [
  new RegExp(`backe repo (?:${REPO_SUBCOMMANDS.join('|')})\\b`, 'g'),
  /--repo\b/g,
  /\brepo=/g,
  /`repos:`/g,
  /\brepo_\w+/g,
  /\bProject-Repos?\b/g,
  /\b[Pp]roject repos?\b/g,
  /\bBacklog-Repos?\b/g,
  /\b[Bb]acklog repos?\b/g,
  // Datei eines Project-Repos im Backlog; vor `<nick>`, das sonst zuerst wegfiele (Platzhalter in Texten: `<nick>` oder `<x>`).
  /\brepos\/<[^>]*>\.md/g,
  /<nick>/g,
  // Config-Pfade: `repos.<x>.verify`, `backlogs.<x>.repos.<x>`.
  /\brepos\.<[^>]*>/g,
  // Config-Schlüssel der Backstube.
  /\bbackstube\.repo\b/g,
  // Operationen: `repo.add`, `repo.rm`.
  /\brepo\.(?:add|rm)\b/g,
  // Schlüssel in JSON: `"repo"`, `"repos"`.
  /"repos?":/g,
  // Erwähnung des Schlüssels: `Feld "repos"`, `in "repos"`.
  /\b(?:field|key|in|Feld|Schlüssel) "repos?"/g,
  // Die Werte von `backe loop guard --mode`.
  /worktree, repo, scratch/g,
];
/** Verbotene Formen: »repo« allein, »Code-Repo« und »Repository« (repos.md §2.1, §5 »Sprache«). */
const REPO_FORBIDDEN = [/\brepos?\b/i, /\bcode[- ]repos?\b/i, /\brepositor(?:y|ies)\b/i];

/** Verstöße eines Textes gegen die Begriffsregel: der Text ohne die erlaubten Formen, falls er trifft. */
function repoWordHits(text: string): string[] {
  const rest = REPO_ALLOWED_FORMS.reduce((t, form) => t.replace(form, ' '), text);
  return REPO_FORBIDDEN.some((forbidden) => forbidden.test(rest)) ? [text] : [];
}

test('a text function that returns nothing for the placeholder counts as a fallback', () => {
  const byCode = (r: { code: string }): string => {
    switch (r.code) {
      case 'a':
        return 'Repository';
    }
    return undefined as unknown as string;
  };
  expect(callWithPlaceholders(byCode).fellBack).toBe(true);
  expect(callWithPlaceholders(() => '').fellBack).toBe(true);
  expect(callWithPlaceholders((x: string) => `text ${x}`)).toEqual({
    text: 'text <x>',
    fellBack: false,
  });
});

test('the repo-term check catches every form it names', () => {
  expect(REPO_SUBCOMMANDS).toContain('add');
  expect(repoWordHits(REPO_SUBCOMMANDS.map((c) => `backe repo ${c}`).join(', '))).toEqual([]);
  expect(repoWordHits('Unknown repo »x«')).toHaveLength(1);
  expect(repoWordHits('no code repo here')).toHaveLength(1);
  expect(repoWordHits('Code-Repository')).toHaveLength(1);
  expect(repoWordHits('the repositories')).toHaveLength(1);
  expect(repoWordHits('Project-Repo and project repos and Backlog-Repo and backlog repo')).toEqual(
    [],
  );
  expect(
    repoWordHits(
      'see backe repo add, --repo, repo=<nick>, `repos:` and repo_add, "repo": null, field "repos", in "repos"',
    ),
  ).toEqual([]);
  expect(
    repoWordHits('backstube.repo, repos.<x>.verify, repo.add, repo.rm, repos/<nick>.md'),
  ).toEqual([]);
  // Die Ausnahmen sind eng: Prosa, die nur so aussieht, bleibt ein Treffer.
  for (const prose of [
    'the repo.The',
    'das »repo« fehlt',
    'Known repos: a',
    'the repos/ folder',
    "'repo' is missing",
    'Repo is archived',
    'Project REPO',
    'the "repo" is missing',
    'Known "repos" a',
    'backe repo is missing',
  ]) {
    expect(repoWordHits(prose), prose).toHaveLength(1);
  }
});

/** Platzhalter für beliebige Argumente: jede Eigenschaft und jeder Aufruf liefert wieder einen, als Text ist er `<x>`. */
function anything(): unknown {
  return new Proxy(() => undefined, {
    get: (_target, key) =>
      key === Symbol.toPrimitive ? () => '<x>' : key === Symbol.iterator ? undefined : anything(),
    apply: () => anything(),
  });
}

/**
 * Ruft eine Textfunktion mit Platzhaltern auf: erst Strings, dann Listen, dann beliebige Objekte.
 * Je Parameter ein Platzhalter; eine Funktion mit `length` 0 (Rest- oder Default-Parameter) bekommt
 * keinen und läuft mit ihren Defaults. Ein Versuch zählt nur, wenn er einen nicht leeren Text liefert:
 * Eine Funktion, die per `switch` auf einen Code verzweigt, liefert für den Platzhalter `undefined`
 * und hätte sonst keinen ihrer Texte gezeigt. Gelingt keiner, zählen nur die Literale ihres
 * Quelltexts, und `fellBack` ist gesetzt.
 */
function callWithPlaceholders(entry: (...args: never[]) => string): {
  text: string;
  fellBack: boolean;
} {
  for (const placeholder of ['<x>', ['<x>'], anything()]) {
    try {
      const args = Array.from({ length: entry.length }, () => placeholder);
      const text: unknown = (entry as (...args: unknown[]) => unknown)(...args);
      if (text !== undefined && text !== '') return { text: String(text), fellBack: false };
    } catch {
      // nächster Platzhalter
    }
  }
  const literals = entry
    .toString()
    .replace(/\$\{[^}]*\}/g, ' ')
    .replace(/^[^`'"]*/, '');
  return { text: literals, fellBack: true };
}

/**
 * Funktionen, die der Test nicht aufrufen kann und deren Literale er nur aus dem Quelltext liest,
 * je `datei locale key` mit dem Grund. Eine neue Funktion, die so ausfällt, lässt den Test scheitern,
 * statt still ungeprüft zu bleiben.
 */
const NOTIFY_STRUCTURED =
  'bekommt einen OrderReport bzw. eine Liste von Hanging und delegiert an Helfer; die Literale der Funktion prüft der Test aus dem Quelltext';
const HOLD_BY_CODE =
  'verzweigt per switch auf HoldReason.code; der Test ruft sie je Code aus HOLD_CODES (»repo in the hold texts …«)';
const STATUS_TABLE =
  'schlägt den Status in einem Objektliteral nach; dessen Literale aus dem Quelltext sind alle Texte der Funktion';
const FALLBACK_ALLOWED: Record<string, string> = {
  'src/cli/commands/repo.messages.ts en scanStatus': STATUS_TABLE,
  'src/cli/commands/repo.messages.ts de scanStatus': STATUS_TABLE,
  'src/loop/workflows.messages.ts en hold': HOLD_BY_CODE,
  'src/loop/workflows.messages.ts de hold': HOLD_BY_CODE,
  'src/loop/notify.messages.ts en done': NOTIFY_STRUCTURED,
  'src/loop/notify.messages.ts de done': NOTIFY_STRUCTURED,
  'src/loop/notify.messages.ts de stuck': NOTIFY_STRUCTURED,
};

test('repo in texts only ever means a Project-Repo', async () => {
  const hits: string[] = [];
  const fellBack: string[] = [];
  const files = [...(await sources(SRC)), ...(await webSources(WEB_SRC))];
  for (const file of files.filter((f) => f.endsWith('.messages.ts'))) {
    const rel = relative(join(SRC, '..'), file).split(sep).join('/');
    const mod = (await import(file)) as { m?: Record<symbol, never> };
    const texts = mod.m?.[CATALOG_TEXTS as symbol] as
      | Record<'en' | 'de', Record<string, string | ((...args: never[]) => string)>>
      | undefined;
    if (texts === undefined) continue;
    for (const locale of ['en', 'de'] as const) {
      for (const [key, entry] of Object.entries(texts[locale])) {
        let text = entry as string;
        if (typeof entry === 'function') {
          const called = callWithPlaceholders(entry);
          text = called.text;
          if (called.fellBack) fellBack.push(`${rel} ${locale} ${key}`);
        }
        for (const hit of repoWordHits(text)) hits.push(`${rel} ${locale} ${key}: ${hit}`);
      }
    }
  }
  expect(fellBack.sort()).toEqual(Object.keys(FALLBACK_ALLOWED).sort());
  expect(hits).toEqual([]);
});

/** Alle `description` in einem JSON-Schema, mit Pfad. */
function schemaDescriptions(node: unknown, at: string): [string, string][] {
  if (Array.isArray(node)) return node.flatMap((v, i) => schemaDescriptions(v, `${at}[${i}]`));
  if (node === null || typeof node !== 'object') return [];
  return Object.entries(node).flatMap(([k, v]) =>
    k === 'description' && typeof v === 'string'
      ? [[at, v] as [string, string]]
      : schemaDescriptions(v, `${at}.${k}`),
  );
}

test('the schema walk finds every .describe() text', () => {
  const schema = z.object({
    a: z.string().describe('one'),
    b: z.array(z.string().describe('two')),
  });
  expect(
    schemaDescriptions(z.toJSONSchema(schema, { io: 'input' }), 'input').map(([, t]) => t),
  ).toEqual(['one', 'two']);
});

/** Die Tools tragen heute keine `.describe()`-Texte; kämen welche, prüft der Test sie mit. */
test('repo in tool descriptions only ever means a Project-Repo', () => {
  const hits: string[] = [];
  for (const tool of TOOLS) {
    const texts: [string, string][] = [
      ['description', tool.description],
      ...schemaDescriptions(
        z.toJSONSchema(tool.input, { io: 'input', unrepresentable: 'any' }),
        'input',
      ),
    ];
    for (const [at, text] of texts) {
      for (const hit of repoWordHits(text)) hits.push(`${tool.name} ${at}: ${hit}`);
    }
  }
  expect(hits).toEqual([]);
});

/** Jeder Code eines Hold-Grundes; `satisfies` lässt den Typcheck scheitern, wenn einer fehlt. */
const HOLD_CODES = {
  unknown_workflow: true,
  unknown_choice: true,
  unknown_harness: true,
  repo_missing: true,
  repo_not_local: true,
  verify_missing: true,
  target_missing: true,
  target_sprint: true,
  worktree_failed: true,
  dir_outside: true,
  dir_missing: true,
  local_file_outside: true,
  prepare_failed: true,
  proposal_not_specified: true,
  proposal_declined: true,
  proposal_built: true,
  proposal_rejected: true,
  proposal_missing: true,
  proposal_unreadable: true,
} satisfies Record<HoldReason['code'], true>;

/** Texte, die ein Mensch im Backlog liest, aber nicht im Katalog stehen: `loop/backlog-texts.ts`. */
test('repo in the backlog texts of the Backstube only ever means a Project-Repo', () => {
  const hits: string[] = [];
  const fellBack: string[] = [];
  for (const code of Object.keys(HOLD_CODES)) {
    // `detail` ist gefüllt: jedes Feld liefert den Platzhalter, auch `url`.
    const reason = { code, detail: anything() } as unknown as HoldReason;
    for (const hit of repoWordHits(backlogTexts.holdText(reason)))
      hits.push(`holdText ${code}: ${hit}`);
  }
  for (const [name, fn] of Object.entries(backlogTexts)) {
    if (typeof fn !== 'function' || name === 'holdText' || name === 'orderReportComment') continue;
    const called = callWithPlaceholders(fn as (...args: never[]) => string);
    if (called.fellBack) fellBack.push(name);
    for (const hit of repoWordHits(called.text)) hits.push(`${name}: ${hit}`);
  }
  const report: OrderReport = {
    order: 1,
    kind: 'issue',
    ref: 'bk-1',
    repos: [{ repo: 'api', issues: [{ issue: 'bk-1', title: 'T', commit: 'abcdef0123' }] }],
    without_commit: [{ issue: 'bk-2', title: 'T' }],
    dropped: [{ issue: 'bk-3', title: 'T', state: 'cancelled' }],
    questions: 2,
    triaged: 1,
    predecided: 0,
    duration_s: 60,
    sprint_closed: true,
  };
  for (const hit of repoWordHits(backlogTexts.orderReportComment(report))) {
    hits.push(`orderReportComment: ${hit}`);
  }
  // Textfunktionen, die der Test nur aus dem Quelltext lesen kann: zurzeit keine;
  // `orderReportComment` bekommt oben einen echten Bericht.
  expect(fellBack).toEqual([]);
  expect(hits).toEqual([]);
});

/** `hold` in `loop/workflows.messages.ts` verzweigt auf den Code: je Sprache einmal je Code. */
test('repo in the hold texts of both languages only ever means a Project-Repo', () => {
  const texts = workflowMessages[CATALOG_TEXTS as never] as Record<
    'en' | 'de',
    { hold: (r: HoldReason) => string }
  >;
  const hits: string[] = [];
  for (const locale of ['en', 'de'] as const) {
    for (const code of Object.keys(HOLD_CODES)) {
      // `detail` ist gefüllt: jedes Feld liefert den Platzhalter, auch `url`.
      const text = texts[locale].hold({ code, detail: anything() } as unknown as HoldReason);
      expect(text, `${locale} ${code}`).toEqual(expect.any(String));
      for (const hit of repoWordHits(text)) hits.push(`${locale} ${code}: ${hit}`);
    }
  }
  expect(hits).toEqual([]);
});
