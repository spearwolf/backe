/**
 * Lesende Primitive über die Historie für `verify` (backe.md §2.13). Revisionen stehen hinter
 * `--end-of-options`, Objekte werden NUL-getrennt über `cat-file -Z` gelesen.
 */
import { BackeError } from '../core/errors.ts';
import { git, gitBytes } from './exec.ts';
import { m } from './history.messages.ts';
import { openRepo } from './store/profile.ts';
import { isValidName, resolveRef } from './store/refs.ts';

const USER_FILE = /^users\/([^/]+)\.md$/;
const OBJECT_HEADER = /^([0-9a-f]+) ([a-z]+) (\d+)$/;

/** Für jeden Aufruf hier: Replace-Refs (`git replace`) schieben verify keine anderen Objekte unter. */
const ENV = { GIT_NO_REPLACE_OBJECTS: '1' } as const;

/** `git log` ohne `log.showSignature` aus der User-Config, das die Ausgabe verändern würde. */
const LOG = ['-c', 'log.showSignature=false', 'log'] as const;

/** `gpgsig` ist die erste Zeile des Signatur-Headers (`gpgsig-sha256` bei SHA-256), sonst fehlt er. */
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

/** Handles, deren `users/<handle>.md` in der Historie bis `rev` irgendwann gelöscht wurde. */
export async function removedHandles(wc: string, rev: string): Promise<Set<string>> {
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
  return handles;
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
 * bleiben draußen. Was von einer Arbeitskopie abhängt (Abstammung, Existenz), trägt ihren Pfad im
 * Schlüssel. Zuletzt Gelesenes bleibt, bis `CACHE_BYTES` erreicht ist.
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

function recall(spec: string, withContent: boolean): CatObject | undefined {
  const obj = cached<CatObject>(objectKey(spec));
  return obj === undefined || (withContent && obj.content === undefined) ? undefined : obj;
}

function rememberObject(spec: string, found: CatObject): void {
  if ((found.content?.length ?? 0) > CACHE_MAX_OBJECT) return;
  // Eine Kopie: `content` ist ein Ausschnitt der ganzen Ausgabe, die sonst mit im Cache bliebe.
  const obj = { ...found, content: found.content && Buffer.from(found.content) };
  remember(objectKey(spec), obj, ENTRY_BYTES + (obj.content?.length ?? 0));
}

/** `cat-file --batch[-check] -Z` über `specs`; was unter einer Objekt-ID steht, aus dem Cache. */
async function catFile(
  wc: string,
  specs: readonly string[],
  withContent: boolean,
): Promise<Map<string, CatObject>> {
  const found = new Map<string, CatObject>();
  const ask: string[] = [];
  for (const spec of new Set(specs)) {
    const hit = PINNED.test(spec) ? recall(spec, withContent) : undefined;
    if (hit === undefined) ask.push(spec);
    else found.set(spec, hit);
  }
  if (ask.length === 0) return found;
  const { stdout } = await gitBytes(['cat-file', withContent ? '--batch' : '--batch-check', '-Z'], {
    cwd: wc,
    env: ENV,
    input: ask.map((s) => `${s}\0`).join(''),
  });
  for (const [spec, obj] of parseCatFile(stdout, ask, withContent)) {
    found.set(spec, obj);
    if (PINNED.test(spec)) rememberObject(spec, obj);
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
  const revs = range.from === undefined ? [range.to] : [range.to, `^${range.from}`];
  const { stdout } = await git(
    ['rev-list', '--topo-order', '--reverse', '--parents', '--end-of-options', ...revs, '--'],
    { cwd: wc, env: ENV },
  );
  const lines = stdout.split('\n').filter((l) => l !== '');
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
    const gpgsig = headers.find((h) => h.startsWith(prefix))?.slice(prefix.length);
    return { sha, parents, message: body < 0 ? '' : raw.toString('utf8', body + 2), gpgsig };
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
  return [...(await memo(key, () => readTreeChanges(wc, parent, sha)))];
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
 * Ausgabe nennt nur den Commit; ein Paar ohne Änderungen nennt git gar nicht, es ist leer.
 */
export async function prefetchTreeChanges(
  wc: string,
  pairs: readonly { parent: string; sha: string }[],
): Promise<void> {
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
  return [...(await memo(key, () => readTree(wc, tree)))];
}

async function readTree(wc: string, tree: string): Promise<TreeEntry[]> {
  const { stdout } = await git(['ls-tree', '-z', '--end-of-options', tree], {
    cwd: wc,
    env: ENV,
  });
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

/** Wurzel-Commits der Historie von `rev`. */
export async function rootCommits(wc: string, rev: string): Promise<string[]> {
  return [...(await memo(OID.test(rev) ? `roots\0${rev}` : undefined, () => readRoots(wc, rev)))];
}

async function readRoots(wc: string, rev: string): Promise<string[]> {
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
  const { stdout } = await git(
    ['rev-parse', '-q', '--verify', '--end-of-options', `${rev}^{commit}`],
    { cwd: wc, env: ENV, okExitCodes: [1, 128] },
  );
  const sha = stdout.trim();
  if (sha === '') throw new BackeError('not_found', m.revisionNotFound(rev));
  return sha;
}
