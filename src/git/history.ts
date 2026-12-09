/**
 * Lesende Primitive über die Historie für `verify` (backe.md §2.13). Für ein Repo mit bekanntem
 * Profil und volle Objekt-IDs antwortet der Store im eigenen Prozess (backe.md §2.26), sonst die
 * CLI: Revisionen stehen dort hinter `--end-of-options`, Objekte kommen NUL-getrennt über
 * `cat-file -Z`. Beide Wege liefern dasselbe.
 */
import { BackeError } from '../core/errors.ts';
import { git, gitBytes } from './exec.ts';
import { m } from './history.messages.ts';
import { readLocalState, writeLocalState } from './local-state.ts';
import * as graph from './store/graph.ts';
import { createObjectStore, type ObjectStore, type ObjectType } from './store/objects.ts';
import { openRepo } from './store/profile.ts';
import { isValidName, resolveRef } from './store/refs.ts';

const USER_FILE = /^users\/([^/]+)\.md$/;
const OBJECT_HEADER = /^([0-9a-f]+) ([a-z]+) (\d+)$/;

/** Für jeden Aufruf hier: Replace-Refs (`git replace`) schieben verify keine anderen Objekte unter. */
const ENV = { GIT_NO_REPLACE_OBJECTS: '1' } as const;

/** `git log` ohne `log.showSignature` aus der User-Config, das die Ausgabe verändern würde. */
const LOG = ['-c', 'log.showSignature=false', 'log'] as const;

/**
 * `gpgsig` ist der Signatur-Header (`gpgsig-sha256` bei SHA-256) samt Folgezeilen, ohne deren
 * führendes Leerzeichen; ohne Signatur fehlt er.
 */
export type CommitInfo = {
  sha: string;
  parents: string[];
  message: string;
  gpgsig: string | undefined;
};
export type Signature = { status: string; fingerprint: string; principal: string };
export type RawChange = {
  path: string;
  status: 'A' | 'M' | 'D' | 'T';
  oldMode: string;
  newMode: string;
};
export type TreeEntry = { mode: string; type: string; oid: string; name: string };

/**
 * Handles, deren `users/<handle>.md` in der Historie bis `rev` irgendwann gelöscht wurde; für eine
 * volle ID gemerkt. Bleibt bei der CLI: ein Diff je Commit der ganzen Historie, das schafft
 * `git log` schneller als der Store.
 */
export async function removedHandles(wc: string, rev: string): Promise<Set<string>> {
  const key = OID.test(rev) ? `removed\0${rev}` : undefined;
  return new Set(await memo(key, () => readRemovedHandles(wc, rev)));
}

async function readRemovedHandles(wc: string, rev: string): Promise<string[]> {
  const { stdout } = await git(
    [
      ...LOG,
      '--format=',
      '--name-only',
      '-z',
      '--diff-filter=D',
      '--end-of-options',
      rev,
      '--',
      'users/',
    ],
    { cwd: wc, env: { ...ENV, GIT_LITERAL_PATHSPECS: '1' } },
  );
  const handles = new Set<string>();
  for (const entry of stdout.split('\0')) {
    const handle = USER_FILE.exec(entry.trim())?.[1];
    if (handle !== undefined) handles.add(handle);
  }
  return [...handles];
}

type CatObject = { oid: string; type: string; content: Buffer | undefined };

const truncated = () => new BackeError('unexpected', m.catFileTruncated);

/**
 * Zerlegt die Ausgabe von `cat-file --batch[-check] -Z` zu `specs`; fehlende oder mehrdeutige
 * Spezifikationen fehlen in der Map. Endet die Ausgabe vor dem letzten Eintrag → `unexpected`.
 */
export function parseCatFile(
  stdout: Buffer,
  specs: readonly string[],
  withContent: boolean,
): Map<string, CatObject> {
  const found = new Map<string, CatObject>();
  let pos = 0;
  for (const spec of specs) {
    const end = stdout.indexOf(0, pos);
    if (end < 0) throw truncated();
    const header = OBJECT_HEADER.exec(stdout.toString('utf8', pos, end));
    pos = end + 1;
    if (header === null) continue;
    const [, oid = '', type = '', size = '0'] = header;
    let content: Buffer | undefined;
    if (withContent) {
      if (pos + Number(size) + 1 > stdout.length) throw truncated();
      content = stdout.subarray(pos, pos + Number(size));
      pos += Number(size) + 1;
    }
    found.set(spec, { oid, type, content });
  }
  return found;
}

/** Eine volle Objekt-ID (SHA-1 oder SHA-256). */
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** Eine volle Objekt-ID, allein oder vor `:<pfad>`. */
const PINNED = /^(?:[0-9a-f]{40}|[0-9a-f]{64})(?::|$)/;
const CACHE_BYTES = 32 * 1024 * 1024;
/** Größere Objekte (Anhänge) liest jeder Aufruf neu, statt den Cache zu leeren. */
const CACHE_MAX_OBJECT = 1024 * 1024;
/** Geschätzte Größe eines abgeleiteten Ergebnisses ohne Blob-Inhalt. */
const ENTRY_BYTES = 256;

/**
 * Was aus Objekt-IDs folgt, ändert sich nie, in keinem Repo: der Inhalt unter `<id>` oder
 * `<id>:<pfad>`, die Änderungen zwischen zwei Commits, die Einträge eines Baums. Darum gilt dieser
 * Cache prozessweit über alle Arbeitskopien; die Backstube hält mehrere Klone desselben Backlogs in
 * einem Prozess, und `verify` liest dieselben Stände bei jedem Sync und jedem Write. Gemerkt wird
 * nur Gefundenes, denn Fehlendes kann ein Fetch noch bringen; Refs wie `HEAD` bewegen sich und
 * bleiben draußen. Inhalt gilt global, Existenz je Repo: Ein Objekt, das ein anderes Repo des
 * Prozesses gefunden hat, liegt deshalb nicht auch hier, und was Existenz oder Abstammung in einer
 * Arbeitskopie beantwortet, trägt ihren Pfad im Schlüssel oder ihr Repo im Eintrag (`Remembered`).
 * Zuletzt Gelesenes bleibt, bis `CACHE_BYTES` erreicht ist.
 */
const cache = new Map<string, { value: unknown; size: number }>();
let cacheBytes = 0;

export function cached<V>(key: string): V | undefined {
  const entry = cache.get(key);
  if (entry === undefined) return undefined;
  cache.delete(key);
  cache.set(key, entry);
  return entry.value as V;
}

export function remember(key: string, value: unknown, size = ENTRY_BYTES): void {
  const old = cache.get(key);
  if (old !== undefined) cacheBytes -= old.size;
  cache.delete(key);
  cache.set(key, { value, size });
  cacheBytes += size;
  for (const [k, evicted] of cache) {
    if (cacheBytes <= CACHE_BYTES) break;
    cache.delete(k);
    cacheBytes -= evicted.size;
  }
}

/** Leert den Cache; für Tests, die einzeln zählen, was sie git fragen. */
export function clearGitCache(): void {
  cache.clear();
  cacheBytes = 0;
}

/** `compute()` einmal je `key`; ohne `key` (etwa bei einem Ref statt einer ID) jedes Mal. */
async function memo<V>(key: string | undefined, compute: () => Promise<V>): Promise<V> {
  if (key === undefined) return compute();
  const hit = cached<V>(key);
  if (hit !== undefined) return hit;
  const value = await compute();
  remember(key, value);
  return value;
}

const objectKey = (spec: string) => `object\0${spec}`;

/**
 * Ein gemerktes Objekt und die Repos, in denen es gefunden wurde: das Objektverzeichnis, wo der
 * Store liest, sonst die Arbeitskopie. In jedem anderen Repo muss es sich erst finden lassen.
 */
type Remembered = CatObject & { repos: Set<string> };

function recall(spec: string, withContent: boolean): Remembered | undefined {
  const obj = cached<Remembered>(objectKey(spec));
  return obj === undefined || (withContent && obj.content === undefined) ? undefined : obj;
}

function rememberObject(repo: string, spec: string, found: CatObject): void {
  const known = cached<Remembered>(objectKey(spec));
  known?.repos.add(repo);
  if (known !== undefined && (known.content !== undefined || found.content === undefined)) return;
  if ((found.content?.length ?? 0) > CACHE_MAX_OBJECT) return;
  // Eine Kopie: `content` ist ein Ausschnitt der ganzen Ausgabe, die sonst mit im Cache bliebe.
  const obj = { ...found, content: found.content && Buffer.from(found.content) };
  const repos = new Set([...(known?.repos ?? []), repo]);
  remember(objectKey(spec), { ...obj, repos }, ENTRY_BYTES + (obj.content?.length ?? 0));
}

/** Ein Objekt-Store je Objektverzeichnis, prozessweit; er liest Packs nach Fehlgriffen neu ein. */
const stores = new Map<string, ObjectStore>();

/**
 * Der Store für `wc`, wenn er das Repo bedienen darf (`openRepo`), sonst `undefined` und die CLI;
 * `id` benennt sein Objektverzeichnis. Gelesenes läuft durch denselben Cache wie die Ausgabe von
 * `cat-file`; was ein anderes Repo gemerkt hat, gilt hier erst, wenn der Store es findet.
 */
export function storeOf(wc: string): (graph.Repo & { id: string }) | undefined {
  const profile = openRepo(wc);
  if (profile === undefined) return undefined;
  const id = `${profile.objectFormat}\0${profile.objectsDir}`;
  const store = stores.get(id) ?? createObjectStore(profile);
  stores.set(id, store);
  return {
    id,
    format: profile.objectFormat,
    async read(oid) {
      const hit = recall(oid, true);
      if (hit === undefined) {
        const obj = await store.read(oid);
        if (obj !== undefined) rememberObject(id, oid, { oid, ...obj });
        return obj;
      }
      if (!hit.repos.has(id)) {
        if (!(await store.has(oid))) return undefined;
        hit.repos.add(id);
      }
      return { type: hit.type as ObjectType, content: hit.content as Buffer };
    },
  };
}

const FULL_OID = { sha1: /^[0-9a-f]{40}$/, sha256: /^[0-9a-f]{64}$/ } as const;
/** `<id>` oder `<id>:<pfad>` ohne leere Segmente und ohne `./`, `../` am Anfang (relativ zu cwd). */
const STORE_SPEC = /^([0-9a-f]+)(?::(?!\.\.?(?:\/|$))(?:[^/]+(?:\/[^/]+)*)?)?$/;

/** Der Store, wenn er `wc` bedient und alle `revs` volle IDs seines Formats sind. */
function storeFor(wc: string, ...revs: (string | undefined)[]): graph.Repo | undefined {
  const repo = storeOf(wc);
  return repo && revs.every((r) => r === undefined || FULL_OID[repo.format].test(r))
    ? repo
    : undefined;
}

/** `cat-file --batch[-check] -Z` über `specs`; was unter einer Objekt-ID steht, aus dem Cache. */
async function catFile(
  wc: string,
  specs: readonly string[],
  withContent: boolean,
): Promise<Map<string, CatObject>> {
  const found = new Map<string, CatObject>();
  const ask: string[] = [];
  const repo = storeOf(wc);
  const here = repo?.id ?? wc;
  for (const spec of new Set(specs)) {
    const hit = PINNED.test(spec) ? recall(spec, withContent) : undefined;
    const id = STORE_SPEC.exec(spec)?.[1];
    if (hit?.repos.has(here)) found.set(spec, hit);
    else if (repo === undefined || id === undefined || !FULL_OID[repo.format].test(id)) {
      ask.push(spec);
    } else {
      const obj = await graph.lookup(repo, spec);
      if (obj === undefined) continue;
      found.set(spec, obj);
      rememberObject(here, spec, obj);
    }
  }
  if (ask.length === 0) return found;
  const { stdout } = await gitBytes(['cat-file', withContent ? '--batch' : '--batch-check', '-Z'], {
    cwd: wc,
    env: ENV,
    input: ask.map((s) => `${s}\0`).join(''),
  });
  for (const [spec, obj] of parseCatFile(stdout, ask, withContent)) {
    found.set(spec, obj);
    if (PINNED.test(spec)) rememberObject(here, spec, obj);
  }
  return found;
}

/**
 * Commits von `to` aus, älteste zuerst (`from` exklusiv). Die Reihenfolge kommt aus `rev-list
 * --topo-order` und hängt nicht an Commit-Daten; die Nachricht aus dem Commit-Objekt, damit kein
 * Zeichen darin die Zerlegung stört.
 */
export async function listCommits(
  wc: string,
  range: { from: string | undefined; to: string },
): Promise<CommitInfo[]> {
  // `X ^X` ist leer; nur für einen bekannten Commit, sonst meldet git den Fehler.
  if (range.from === range.to && isKnownCommit(wc, range.to)) return [];
  const repo = storeFor(wc, range.from, range.to);
  let lines: string[];
  if (repo !== undefined) {
    const commits =
      range.from === undefined
        ? await graph.ancestors(repo, range.to)
        : (await graph.difference(repo, range.to, range.from)).a;
    lines = graph
      .topoOrder(range.to, commits)
      .reverse()
      .map((sha) => [sha, ...(commits.get(sha) ?? [])].join(' '));
  } else {
    const revs = range.from === undefined ? [range.to] : [range.to, `^${range.from}`];
    const { stdout } = await git(
      ['rev-list', '--topo-order', '--reverse', '--parents', '--end-of-options', ...revs, '--'],
      { cwd: wc, env: ENV },
    );
    lines = stdout.split('\n').filter((l) => l !== '');
  }
  const objects = await catFile(
    wc,
    lines.map((l) => l.split(' ')[0] as string),
    true,
  );
  return lines.map((line) => {
    const [sha = '', ...parents] = line.split(' ');
    const raw = objects.get(sha)?.content ?? Buffer.alloc(0);
    const body = raw.indexOf('\n\n');
    const headers = raw.toString('utf8', 0, body < 0 ? raw.length : body).split('\n');
    const prefix = sha.length === 64 ? 'gpgsig-sha256 ' : 'gpgsig ';
    const at = headers.findIndex((h) => h.startsWith(prefix));
    let gpgsig: string | undefined;
    if (at >= 0) {
      const sig = [(headers[at] as string).slice(prefix.length)];
      for (const next of headers.slice(at + 1)) {
        if (!next.startsWith(' ')) break;
        sig.push(next.slice(1));
      }
      gpgsig = sig.join('\n');
    }
    return { sha, parents, message: body < 0 ? '' : raw.toString('utf8', body + 2), gpgsig };
  });
}

/**
 * Commits ab `rev`, die `path` ändern, neueste zuerst: erster Parent (beim Wurzel-Commit
 * `undefined`) und Commit-Zeit in Sekunden. Ein `git log` für die ganze Kette.
 */
export async function pathCommits(
  wc: string,
  rev: string,
  path: string,
): Promise<{ sha: string; parent: string | undefined; time: number }[]> {
  const { stdout } = await git(
    [...LOG, '--format=%H%x00%P%x00%ct%x1e', '--end-of-options', rev, '--', path],
    { cwd: wc, env: { ...ENV, GIT_LITERAL_PATHSPECS: '1' } },
  );
  return stdout
    .split('\x1e')
    .map((record) => record.replace(/^\n/, ''))
    .filter((record) => record !== '')
    .map((record) => {
      const [sha = '', parents = '', time = '0'] = record.split('\0');
      const [parent] = parents.split(' ');
      return { sha, parent: parent === '' ? undefined : parent, time: Number(time) };
    });
}

/** Signaturstatus je Commit, geprüft gegen die `allowed_signers`-Datei `allowedSigners`. */
export async function signatures(
  wc: string,
  shas: readonly string[],
  allowedSigners: string,
): Promise<Map<string, Signature>> {
  const result = new Map<string, Signature>();
  if (shas.length === 0) return result;
  const { stdout } = await git(
    [
      '-c',
      `gpg.ssh.allowedSignersFile=${allowedSigners}`,
      ...LOG,
      '--no-walk=unsorted',
      '--stdin',
      '--format=%H%x00%G?%x00%GK%x00%GS%x1e',
    ],
    { cwd: wc, env: ENV, input: `${shas.join('\n')}\n` },
  );
  for (const record of stdout.split('\x1e')) {
    const [sha = '', status = '', fingerprint = '', principal = ''] = record
      .replace(/^\n/, '')
      .split('\0');
    if (sha !== '') result.set(sha, { status, fingerprint, principal });
  }
  return result;
}

/** Änderungen von `parent` (ohne: leerer Baum) nach `sha`, rekursiv, ohne Rename-Erkennung. */
export async function treeChanges(
  wc: string,
  parent: string | undefined,
  sha: string,
): Promise<RawChange[]> {
  const pinned = OID.test(sha) && (parent === undefined || OID.test(parent));
  const key = pinned ? diffKey(parent, sha) : undefined;
  const repo = storeFor(wc, parent, sha);
  return [
    ...(await memo(key, () =>
      repo === undefined ? readTreeChanges(wc, parent, sha) : graph.treeChanges(repo, parent, sha),
    )),
  ];
}

const diffKey = (parent: string | undefined, sha: string) => `diff\0${parent ?? ''}\0${sha}`;

/** Ein Eintrag von `diff-tree --raw -z`: `:<alt> <neu> <alt-id> <neu-id> <status>` und der Pfad. */
function rawChange(meta: string, path: string): RawChange {
  const [oldMode = '', newMode = '', , , status = ''] = meta.slice(1).split(' ');
  return { path, status: status as RawChange['status'], oldMode, newMode };
}

/**
 * Legt die Änderungen vieler Paare aus vollen IDs mit einem `diff-tree --stdin` in den Cache, damit
 * `treeChanges` sie danach ohne Prozess liefert. Je Commit zählt nur sein erstes Paar, denn die
 * Ausgabe nennt nur den Commit; ein Paar ohne Änderungen nennt git gar nicht, es ist leer. Mit
 * Store nichts: `treeChanges` rechnet dann ohnehin im Prozess.
 */
export async function prefetchTreeChanges(
  wc: string,
  pairs: readonly { parent: string; sha: string }[],
): Promise<void> {
  if (storeOf(wc) !== undefined) return;
  const ask = new Map<string, string>();
  for (const { parent, sha } of pairs) {
    if (ask.has(sha) || !OID.test(parent) || !OID.test(sha)) continue;
    if (cached(diffKey(parent, sha)) === undefined) ask.set(sha, parent);
  }
  if (ask.size === 0) return;
  const { stdout } = await git(['diff-tree', '-r', '-z', '--no-renames', '--raw', '--stdin'], {
    cwd: wc,
    env: ENV,
    input: [...ask].map(([sha, parent]) => `${sha} ${parent}\n`).join(''),
  });
  const bySha = new Map<string, RawChange[]>();
  let current: RawChange[] = [];
  const fields = stdout.split('\0');
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i] as string;
    if (field.startsWith(':')) {
      i++;
      current.push(rawChange(field, fields[i] as string));
    } else if (field !== '') {
      current = [];
      bySha.set(field.trim(), current);
    }
  }
  for (const [sha, parent] of ask) remember(diffKey(parent, sha), bySha.get(sha) ?? []);
}

async function readTreeChanges(
  wc: string,
  parent: string | undefined,
  sha: string,
): Promise<RawChange[]> {
  const revs =
    parent === undefined ? ['--root', '--end-of-options', sha] : ['--end-of-options', parent, sha];
  const { stdout } = await git(
    ['diff-tree', '-r', '-z', '--no-renames', '--raw', '--no-commit-id', ...revs],
    { cwd: wc, env: ENV },
  );
  const fields = stdout.split('\0');
  const changes: RawChange[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    changes.push(rawChange(fields[i] as string, fields[i + 1] as string));
  }
  return changes;
}

/** Blob-Inhalte je `<rev>:<pfad>` (oder Objekt-ID); fehlend oder kein Blob → `null`. */
export async function readBlobs(
  wc: string,
  specs: readonly string[],
): Promise<Map<string, Buffer | null>> {
  const objects = await catFile(wc, specs, true);
  return new Map(
    specs.map((spec) => {
      const obj = objects.get(spec);
      return [spec, obj?.type === 'blob' ? (obj.content as Buffer) : null];
    }),
  );
}

/** Objekt-ID und -Typ je Spezifikation (`<rev>:<pfad>`); fehlend → `undefined`. */
export async function objectInfo(
  wc: string,
  specs: readonly string[],
): Promise<Map<string, { oid: string; type: string } | undefined>> {
  const objects = await catFile(wc, specs, false);
  return new Map(
    specs.map((spec) => {
      const obj = objects.get(spec);
      return [spec, obj && { oid: obj.oid, type: obj.type }];
    }),
  );
}

/** Einträge eines Baums (nicht rekursiv). */
export async function listTree(wc: string, tree: string): Promise<TreeEntry[]> {
  const key = OID.test(tree) ? `tree\0${tree}` : undefined;
  const repo = storeFor(wc, tree);
  return [
    ...(await memo(key, () =>
      repo === undefined ? readTree(wc, tree) : graph.treeEntries(repo, tree),
    )),
  ];
}

/**
 * Alle Einträge außer Bäumen unter `rev` (`ls-tree -r`), Pfade voll im Feld `name`; mit `dir` nur
 * der Eintrag dort oder alles darunter.
 */
export async function listFiles(wc: string, rev: string, dir?: string): Promise<TreeEntry[]> {
  const repo = storeFor(wc, rev);
  if (repo !== undefined) return graph.treeFiles(repo, rev, dir);
  const paths = dir === undefined ? [] : ['--', dir];
  const { stdout } = await git(
    ['ls-tree', '-r', '-z', '--full-tree', '--end-of-options', rev, ...paths],
    {
      cwd: wc,
      env: { ...ENV, GIT_LITERAL_PATHSPECS: '1' },
    },
  );
  return parseLsTree(stdout);
}

async function readTree(wc: string, tree: string): Promise<TreeEntry[]> {
  const { stdout } = await git(['ls-tree', '-z', '--end-of-options', tree], {
    cwd: wc,
    env: ENV,
  });
  return parseLsTree(stdout);
}

function parseLsTree(stdout: string): TreeEntry[] {
  return stdout
    .split('\0')
    .filter((e) => e !== '')
    .map((entry) => {
      const tab = entry.indexOf('\t');
      const [mode = '', type = '', oid = ''] = entry.slice(0, tab).split(' ');
      return { mode, type, oid, name: entry.slice(tab + 1) };
    });
}

/** Für volle IDs je Arbeitskopie gemerkt: Die Abstammung zweier Commits ändert sich nie. */
export async function isAncestor(wc: string, a: string, b: string): Promise<boolean> {
  if (a === b && isKnownCommit(wc, a)) return true;
  const key = OID.test(a) && OID.test(b) ? `ancestor\0${wc}\0${a}\0${b}` : undefined;
  return memo(key, () => readIsAncestor(wc, a, b));
}

async function readIsAncestor(wc: string, a: string, b: string): Promise<boolean> {
  const repo = storeFor(wc, a, b);
  if (repo !== undefined) return (await graph.difference(repo, a, b)).a.size === 0;
  const { exitCode } = await git(['merge-base', '--is-ancestor', '--end-of-options', a, b], {
    cwd: wc,
    env: ENV,
    okExitCodes: [1],
  });
  return exitCode === 0;
}

/** Bester gemeinsamer Vorfahre von `a` und `b`; keiner oder eine Revision fehlt → `undefined`. */
export async function mergeBase(wc: string, a: string, b: string): Promise<string | undefined> {
  const { stdout, exitCode } = await git(['merge-base', '--end-of-options', a, b], {
    cwd: wc,
    env: ENV,
    okExitCodes: [1, 128],
  });
  return exitCode === 0 ? stdout.trim() : undefined;
}

/**
 * Commits nur in `a` und nur in `b`, wie `rev-list --left-right --count a...b`; ohne `b` alle
 * Commits von `a`.
 */
export async function countCommits(
  wc: string,
  a: string,
  b: string | undefined,
): Promise<[number, number]> {
  const repo = storeFor(wc, a, b);
  if (repo !== undefined) {
    if (b === undefined) return [(await graph.ancestors(repo, a)).size, 0];
    const only = await graph.difference(repo, a, b);
    return [only.a.size, only.b.size];
  }
  const range = b === undefined ? [a] : ['--left-right', `${a}...${b}`];
  const { stdout } = await git(['rev-list', '--count', ...range], { cwd: wc, env: ENV });
  const [left = 0, right = 0] = stdout.trim().split('\t').map(Number);
  return [left, right];
}

const rootsKey = (rev: string) => `roots\0${rev}`;

/** So viele Checkpoints hält `roots`: ein Gang vom Remote-Stand und einer vom lokalen treffen beide. */
const CHECKPOINTS = 4;

type Checkpoint = { commit: string; roots: string[] };

/**
 * Wurzel-Commits der Historie von `rev`. Im Store endet der Gang an Commits, deren Wurzeln schon
 * bekannt sind: aus diesem Prozess oder aus den Checkpoints in `<gitDir>/backe/roots`. Commits
 * sind unveränderlich, also sind die Wurzeln von `rev` die, die der Gang bis zu einem Checkpoint
 * findet, plus dessen Wurzeln; so geht nicht jeder frische Prozess die ganze Historie ab. Die
 * Reihenfolge mehrerer Wurzeln ist dort die des Gangs, nicht die der CLI.
 */
export async function rootCommits(wc: string, rev: string): Promise<string[]> {
  return [...(await memo(OID.test(rev) ? rootsKey(rev) : undefined, () => readRoots(wc, rev)))];
}

/**
 * Die Checkpoints aus `roots`, neueste zuerst; eine ungültige Datei zählt als leer, ein
 * Checkpoint, dessen Commit es nicht (mehr) gibt, fällt weg.
 */
async function readCheckpoints(wc: string, repo: graph.Repo): Promise<Checkpoint[]> {
  let parsed: unknown;
  try {
    parsed = JSON.parse((await readLocalState(wc, 'roots')) ?? '[]');
  } catch {
    return [];
  }
  const oid = FULL_OID[repo.format];
  const valid = (c: Checkpoint) =>
    typeof c === 'object' &&
    c !== null &&
    typeof c.commit === 'string' &&
    oid.test(c.commit) &&
    Array.isArray(c.roots) &&
    c.roots.length > 0 &&
    c.roots.every((r) => typeof r === 'string' && oid.test(r));
  if (!Array.isArray(parsed) || !parsed.every(valid)) return [];
  const out: Checkpoint[] = [];
  for (const c of parsed as Checkpoint[]) {
    if ((await repo.read(c.commit))?.type === 'commit') out.push(c);
  }
  return out;
}

async function readRoots(wc: string, rev: string): Promise<string[]> {
  const repo = storeFor(wc, rev);
  if (repo !== undefined) {
    const checkpoints = await readCheckpoints(wc, repo);
    const roots = new Set<string>();
    const known = (oid: string) => {
      const found =
        cached<string[]>(rootsKey(oid)) ?? checkpoints.find((c) => c.commit === oid)?.roots;
      for (const root of found ?? []) roots.add(root);
      return found !== undefined;
    };
    const walked = await graph.ancestors(repo, rev, known);
    for (const [oid, parents] of walked) {
      if (parents.length === 0) roots.add(oid);
    }
    if (walked.size > 0) {
      const next = [
        { commit: rev, roots: [...roots] },
        ...checkpoints.filter((c) => c.commit !== rev),
      ];
      // Nur eine Abkürzung: Wer das Zustandsverzeichnis nicht schreiben darf, geht eben wieder ganz.
      await writeLocalState(wc, 'roots', JSON.stringify(next.slice(0, CHECKPOINTS))).catch(
        () => undefined,
      );
    }
    return [...roots];
  }
  const { stdout } = await git(['rev-list', '--max-parents=0', '--end-of-options', rev, '--'], {
    cwd: wc,
    env: ENV,
  });
  return stdout.split('\n').filter((l) => l !== '');
}

const commitKey = (wc: string, sha: string) => `commit\0${wc}\0${sha}`;

/**
 * Merkt `sha` als Commit in `wc`, etwa den Commit, auf den HEAD zeigt: git lässt für HEAD und
 * Branches nur Commits zu. Ein späteres `resolveCommit` oder `isAncestor(sha, sha)` fragt git nicht.
 */
export function knownCommit(wc: string, sha: string): void {
  if (OID.test(sha)) remember(commitKey(wc, sha), sha);
}

const isKnownCommit = (wc: string, sha: string) => cached(commitKey(wc, sha)) !== undefined;

/**
 * Volle Commit-ID von `rev`; keine Revision oder kein Commit → `not_found`. Eine volle ID, die als
 * Commit gefunden wurde, bleibt es in dieser Arbeitskopie; das gilt auch für das Ergebnis einer Ref.
 */
export async function resolveCommit(wc: string, rev: string): Promise<string> {
  if (OID.test(rev)) return memo(commitKey(wc, rev), () => readCommit(wc, rev));
  // Volle Ref-Namen und HEAD liest der Store (backe.md §2.26); Kurznamen, `^`, `~`, `:` und
  // Kurz-SHAs löst weiter git auf, sein DWIM wird nicht nachgebaut.
  const full = rev === 'HEAD' || (rev.startsWith('refs/') && isValidName(rev));
  const profile = full ? openRepo(wc) : undefined;
  if (profile !== undefined) {
    const oid = resolveRef(profile, rev);
    if (oid === undefined) throw new BackeError('not_found', m.revisionNotFound(rev));
    // HEAD und Branches lässt git nur auf Commits zeigen; jede andere Ref kann ein Tag oder ein
    // Baum sein und wird über ihre ID geprüft und geschält.
    if (rev !== 'HEAD' && !rev.startsWith('refs/heads/')) {
      return resolveCommit(wc, oid).catch((error: unknown) => {
        if (error instanceof BackeError && error.code === 'not_found')
          throw new BackeError('not_found', m.revisionNotFound(rev));
        throw error;
      });
    }
    knownCommit(wc, oid);
    return oid;
  }
  const sha = await readCommit(wc, rev);
  knownCommit(wc, sha);
  return sha;
}

async function readCommit(wc: string, rev: string): Promise<string> {
  const repo = storeFor(wc, rev);
  if (repo !== undefined) {
    const sha = await graph.peel(repo, rev, 'commit');
    if (sha === undefined) throw new BackeError('not_found', m.revisionNotFound(rev));
    return sha;
  }
  const { stdout } = await git(
    ['rev-parse', '-q', '--verify', '--end-of-options', `${rev}^{commit}`],
    { cwd: wc, env: ENV, okExitCodes: [1, 128] },
  );
  const sha = stdout.trim();
  if (sha === '') throw new BackeError('not_found', m.revisionNotFound(rev));
  return sha;
}
