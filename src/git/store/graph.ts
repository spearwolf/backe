/**
 * Was `history.ts` sonst die git-CLI fragt, über den Objekt-Store (backe.md §2.26, Stufe 3):
 * Objekte unter `<id>` und `<id>:<pfad>`, Bäume wie `ls-tree`, Baum-Diffs wie `diff-tree -r
 * --no-renames`, Abstammung und Commit-Listen wie `rev-list`. Startet keine Prozesse. Revisionen
 * sind volle Objekt-IDs; Refs löst der Aufrufer auf. Ein fehlendes Objekt ist ein Fehler wie bei
 * der CLI, nur beim Nachschlagen (`lookup`) heißt es wie bei `cat-file`: nicht da.
 */
import { BackeError } from '../../core/errors.ts';
import type { RawChange, TreeEntry } from '../history.ts';
import { m } from './graph.messages.ts';
import { type GitObject, type ObjectFormat, parseCommit, parseTree } from './objects.ts';

export type Repo = { format: ObjectFormat; read(oid: string): Promise<GitObject | undefined> };
/** Commits mit ihren Parents, in der Reihenfolge, in der ein Gang sie fand. */
export type Commits = Map<string, readonly string[]>;

async function need(repo: Repo, oid: string, type: GitObject['type']): Promise<GitObject> {
  const obj = await repo.read(oid);
  if (obj === undefined) throw new BackeError('unexpected', m.objectMissing(oid));
  if (obj.type !== type) throw new BackeError('unexpected', m.wrongType(oid, type));
  return obj;
}

/**
 * Commit oder Baum hinter `oid`, Tags geschält (`<id>^{commit}`, `<id>^{tree}`); ein Commit hat
 * seinen Baum. Fehlt es oder passt der Typ nicht → `undefined`.
 */
export async function peel(
  repo: Repo,
  oid: string,
  type: 'commit' | 'tree',
): Promise<string | undefined> {
  for (let id: string | undefined = oid; id !== undefined; ) {
    const obj = await repo.read(id);
    if (obj?.type === type) return id;
    if (obj?.type === 'commit') return parseCommit(obj.content, repo.format).tree;
    if (obj?.type !== 'tag') return undefined;
    id = /^object ([0-9a-f]+)\n/.exec(obj.content.toString('latin1'))?.[1];
  }
  return undefined;
}

const treeOf = (repo: Repo, oid: string) => peel(repo, oid, 'tree');

/** Wie git (`canon_mode`): Bäume, Symlinks und Submodule ohne Rechte, Dateien 644 oder 755. */
function canonical(mode: string): string {
  const bits = Number.parseInt(mode, 8);
  switch (bits & 0o170000) {
    case 0o100000:
      return bits & 0o100 ? '100755' : '100644';
    case 0o120000:
      return '120000';
    case 0o040000:
      return '040000';
    default:
      return '160000';
  }
}

const TYPES: Readonly<Record<string, string>> = { '040000': 'tree', '160000': 'commit' };

function entriesOf(repo: Repo, content: Buffer): TreeEntry[] {
  return parseTree(content, repo.format).map(({ mode, name, oid }) => {
    const canon = canonical(mode);
    return { mode: canon, type: TYPES[canon] ?? 'blob', oid, name };
  });
}

/** Baum hinter `treeish`; fehlt er oder ist `treeish` nichts Baumartiges → Fehler wie bei der CLI. */
async function rootTree(repo: Repo, treeish: string): Promise<string> {
  const tree = await treeOf(repo, treeish);
  if (tree !== undefined) return tree;
  const missing = (await repo.read(treeish)) === undefined;
  throw new BackeError(
    'unexpected',
    missing ? m.objectMissing(treeish) : m.wrongType(treeish, 'tree'),
  );
}

/** Einträge des Baums hinter `treeish` wie `ls-tree`. */
export async function treeEntries(repo: Repo, treeish: string): Promise<TreeEntry[]> {
  return entriesOf(repo, (await need(repo, await rootTree(repo, treeish), 'tree')).content);
}

/**
 * Alle Einträge außer Bäumen unter `treeish` wie `ls-tree -r`, Pfade voll; mit `dir` nur der
 * Eintrag dort oder alles darunter (`-- <dir>`).
 */
export async function treeFiles(repo: Repo, treeish: string, dir?: string): Promise<TreeEntry[]> {
  const out: TreeEntry[] = [];
  const visit = async (tree: string, prefix: string): Promise<void> => {
    for (const e of await treeEntries(repo, tree)) {
      if (e.type === 'tree') await visit(e.oid, `${prefix}${e.name}/`);
      else out.push({ ...e, name: `${prefix}${e.name}` });
    }
  };
  const root = await rootTree(repo, treeish);
  const at = dir === undefined ? undefined : await lookupEntry(repo, root, dir);
  if (dir === undefined) await visit(root, '');
  else if (at?.type === 'tree') await visit(at.oid, `${dir}/`);
  else if (at !== undefined) out.push({ ...at, name: dir });
  return out;
}

/**
 * Einträge geparster Bäume nach Namen, je Baum-ID: Wer viele Pfade eines Baums nachschlägt (ein
 * Snapshot aus `HEAD` liest jedes Issue), parst das Verzeichnis `issues/` sonst je Pfad neu. Der
 * Inhalt folgt aus der ID und gilt repo-übergreifend; ob der Baum im Repo liegt, sagt weiter
 * `repo.read`.
 */
const byName = new Map<string, Map<string, TreeEntry>>();
const BY_NAME_LIMIT = 4096;

function namedEntries(repo: Repo, oid: string, content: Buffer): Map<string, TreeEntry> {
  let named = byName.get(oid);
  if (named === undefined) {
    named = new Map();
    for (const e of entriesOf(repo, content)) if (!named.has(e.name)) named.set(e.name, e);
    if (byName.size >= BY_NAME_LIMIT) byName.delete(byName.keys().next().value as string);
    byName.set(oid, named);
  }
  return named;
}

/** Eintrag unter `path` im Baum `tree`; fehlt er oder ein Baum davor → `undefined`. */
async function lookupEntry(repo: Repo, tree: string, path: string) {
  let entry: TreeEntry | undefined = { mode: '040000', type: 'tree', oid: tree, name: '' };
  for (const name of path.split('/')) {
    const obj: GitObject | undefined =
      entry?.type === 'tree' ? await repo.read(entry.oid) : undefined;
    if (obj?.type !== 'tree' || entry === undefined) return undefined;
    entry = namedEntries(repo, entry.oid, obj.content).get(name);
  }
  return entry;
}

/** Wie `cat-file --batch` für `<id>` oder `<id>:<pfad>`; fehlt etwas → `undefined`. */
export async function lookup(
  repo: Repo,
  spec: string,
): Promise<(GitObject & { oid: string }) | undefined> {
  const colon = spec.indexOf(':');
  let oid: string | undefined = spec;
  if (colon >= 0) {
    const tree = await treeOf(repo, spec.slice(0, colon));
    const path = spec.slice(colon + 1);
    oid = tree === undefined || path === '' ? tree : (await lookupEntry(repo, tree, path))?.oid;
  }
  const obj = oid === undefined ? undefined : await repo.read(oid);
  return obj && oid !== undefined ? { oid, ...obj } : undefined;
}

// --- Baum-Diff ------------------------------------------------------------------------------

/** Sortierschlüssel in Bäumen und im Diff: Verzeichnisse mit `/` am Ende (`base_name_compare`). */
const sortKey = (e: TreeEntry) => Buffer.from(e.type === 'tree' ? `${e.name}/` : e.name);

/**
 * Änderungen von `parent` nach `sha` wie `diff-tree -r --no-renames --raw`, in derselben
 * Reihenfolge. Ohne `parent` wie `diff-tree --root <sha>`: gegen den einzigen Parent, die
 * Wurzel gegen den leeren Baum, ein Merge ohne Ausgabe.
 */
export async function treeChanges(
  repo: Repo,
  parent: string | undefined,
  sha: string,
): Promise<RawChange[]> {
  let from = parent;
  if (parent === undefined) {
    const parents = await parentsOf(repo, sha);
    if (parents.length > 1) return [];
    from = parents[0];
  }
  const out: RawChange[] = [];
  const old = from === undefined ? undefined : await rootTree(repo, from);
  await diffTrees(repo, old, await rootTree(repo, sha), '', out);
  return out;
}

async function diffTrees(
  repo: Repo,
  a: string | undefined,
  b: string | undefined,
  prefix: string,
  out: RawChange[],
): Promise<void> {
  const left = a === undefined ? [] : await treeEntries(repo, a);
  const right = b === undefined ? [] : await treeEntries(repo, b);
  for (let i = 0, j = 0; i < left.length || j < right.length; ) {
    const l = left[i];
    const r = right[j];
    const order =
      l === undefined ? 1 : r === undefined ? -1 : Buffer.compare(sortKey(l), sortKey(r));
    const old = order <= 0 ? l : undefined;
    const now = order >= 0 ? r : undefined;
    if (old !== undefined) i++;
    if (now !== undefined) j++;
    const path = `${prefix}${(old ?? now)?.name}`;
    // Gleicher Schlüssel heißt: beide Bäume oder beide keine.
    if (old?.type === 'tree' || now?.type === 'tree') {
      if (old?.oid !== now?.oid) await diffTrees(repo, old?.oid, now?.oid, `${path}/`, out);
    } else if (old?.oid !== now?.oid || old?.mode !== now?.mode) {
      const status =
        old === undefined
          ? 'A'
          : now === undefined
            ? 'D'
            : old.mode.slice(0, 2) === now.mode.slice(0, 2)
              ? 'M'
              : 'T';
      out.push({ path, status, oldMode: old?.mode ?? '000000', newMode: now?.mode ?? '000000' });
    }
  }
}

// --- Abstammung und Commit-Listen -----------------------------------------------------------

async function parentsOf(repo: Repo, oid: string): Promise<string[]> {
  return parseCommit((await need(repo, oid, 'commit')).content, repo.format).parents;
}

/** `start` und alle seine Vorfahren; bei `stop(oid)` endet der Abstieg vor diesem Commit. */
export async function ancestors(
  repo: Repo,
  start: string,
  stop?: (oid: string) => boolean,
): Promise<Commits> {
  const seen: Commits = new Map();
  const todo = [start];
  for (let oid = todo.pop(); oid !== undefined; oid = todo.pop()) {
    if (seen.has(oid) || stop?.(oid)) continue;
    const parents = await parentsOf(repo, oid);
    seen.set(oid, parents);
    todo.push(...parents);
  }
  return seen;
}

/**
 * Commits nur unter `a` und nur unter `b` (`rev-list a ^b` und `b ^a`). Ohne Merges gehen beide
 * Seiten abwechselnd je einen Commit zurück, bis eine auf einen Commit der anderen trifft: Das
 * ist der gemeinsame Vorfahre, alles darunter haben beide. So kostet der Gang den Abstand zum
 * gemeinsamen Vorfahren, nicht die ganze Historie. Ein Merge unterwegs → beide Historien ganz.
 */
export async function difference(
  repo: Repo,
  a: string,
  b: string,
): Promise<{ a: Commits; b: Commits }> {
  const only: Record<'a' | 'b', Commits> = { a: new Map(), b: new Map() };
  const tip: Record<'a' | 'b', string | undefined> = { a, b };
  while (tip.a !== undefined || tip.b !== undefined) {
    for (const [side, other] of [
      ['a', only.b],
      ['b', only.a],
    ] as const) {
      const oid = tip[side];
      if (oid === undefined) continue;
      if (other.has(oid)) {
        const seen = [...other.keys()];
        for (const below of seen.slice(seen.indexOf(oid))) other.delete(below);
        return only;
      }
      const parents = await parentsOf(repo, oid);
      if (parents.length > 1) return differenceOfAll(repo, a, b);
      only[side].set(oid, parents);
      tip[side] = parents[0];
    }
  }
  return only;
}

async function differenceOfAll(repo: Repo, a: string, b: string) {
  const all = { a: await ancestors(repo, a), b: await ancestors(repo, b) };
  const minus = (x: Commits, y: Commits): Commits => new Map([...x].filter(([oid]) => !y.has(oid)));
  return { a: minus(all.a, all.b), b: minus(all.b, all.a) };
}

/**
 * Reihenfolge von `rev-list --topo-order` über `commits` (alle von `tip` aus erreichbar), neueste
 * zuerst: wie `sort_in_topological_order` in Graph-Ordnung ein Stapel, auf den ein Parent kommt,
 * sobald alle seine Kinder ausgegeben sind — nach einem Merge zuerst die Seite des letzten Parents.
 */
export function topoOrder(tip: string, commits: Commits): string[] {
  const indegree = new Map<string, number>();
  for (const oid of commits.keys()) indegree.set(oid, 1);
  for (const parents of commits.values()) {
    for (const p of parents) {
      const d = indegree.get(p);
      if (d !== undefined) indegree.set(p, d + 1);
    }
  }
  const out: string[] = [];
  const stack = commits.has(tip) ? [tip] : [];
  for (let oid = stack.pop(); oid !== undefined; oid = stack.pop()) {
    for (const p of commits.get(oid) ?? []) {
      const d = indegree.get(p);
      if (d === undefined || d === 0) continue;
      indegree.set(p, d - 1);
      if (d - 1 === 1) stack.push(p);
    }
    indegree.set(oid, 0);
    out.push(oid);
  }
  return out;
}
