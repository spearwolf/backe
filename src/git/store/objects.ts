/**
 * Liest git-Objekte im eigenen Prozess (`backe.md §2.26`, Stufe 3): lose Objekte, Packs mit
 * `.idx` Version 2 samt Deltas und Alternates. Startet keine Prozesse. Ein Store darf lange
 * leben: Fehlt ein Objekt oder verschwindet ein Pack beim Lesen (Fetch, `gc`, `repack`), liest er
 * die Pack-Liste einmal neu und sucht erneut. Dateien öffnet er nur für die Dauer eines Zugriffs,
 * und zwar synchron: Ein Commit-Gang liest Objekt für Objekt, und jeder asynchrone Dateizugriff
 * kostete dort ein Mehrfaches des Lesens selbst.
 */
import { createHash } from 'node:crypto';
import { closeSync, existsSync, fstatSync, openSync, readSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { inflateSync } from 'node:zlib';
import { BackeError } from '../../core/errors.ts';
import { m } from './objects.messages.ts';

export type ObjectFormat = 'sha1' | 'sha256';
export type ObjectType = 'blob' | 'tree' | 'commit' | 'tag';
export type GitObject = { type: ObjectType; content: Buffer };
export type ObjectStore = {
  read(oid: string): Promise<GitObject | undefined>;
  /** Liegt `oid` im Repo (oder einem Alternate)? Ohne das Objekt zu lesen. */
  has(oid: string): Promise<boolean>;
};
/** `mode` sechsstellig wie in `git ls-tree` (`040000`, `100644`), aber nicht kanonisiert. */
export type TreeEntry = { mode: string; name: string; oid: string };
export type Commit = {
  tree: string;
  parents: string[];
  /** Alle Header in Reihenfolge; Fortsetzungszeilen sind mit `\n` an den Wert angehängt. */
  headers: [string, string][];
  message: string;
  /** `gpgsig` (SHA-1) bzw. `gpgsig-sha256` (SHA-256). */
  gpgsig?: string;
};

const HASH_BYTES = { sha1: 20, sha256: 32 } as const;
const OID = { sha1: /^[0-9a-f]{40}$/, sha256: /^[0-9a-f]{64}$/ } as const;
const SIGNATURE_HEADER = { sha1: 'gpgsig', sha256: 'gpgsig-sha256' } as const;
/** Typnummern im Pack; 6 (`OFS_DELTA`) und 7 (`REF_DELTA`) sind Deltas. */
const PACK_TYPES: Readonly<Record<number, ObjectType>> = {
  1: 'commit',
  2: 'tree',
  3: 'blob',
  4: 'tag',
};
const OFS_DELTA = 6;
const REF_DELTA = 7;
/** Wie git: Alternates dürfen bis zu fünf Ebenen tief verschachtelt sein. */
const ALTERNATES_DEPTH = 5;
/** Schutz gegen Zyklen aus `REF_DELTA`; git packt Ketten höchstens 4095 tief. */
const MAX_CHAIN = 10_000;
/** Cache für Delta-Basen; den Cache fertiger Objekte hält `history.ts`. */
const BASE_CACHE_BYTES = 32 * 1024 * 1024;

/** Beschädigte Daten; `read` macht daraus einen `BackeError` mit der gesuchten OID. */
class Corrupt extends Error {}
/** Ein Pack verschwand beim Lesen; nach dem Neueinlesen der Pack-Liste ein Fehler. */
class Retry extends Corrupt {}

function bad(reason: string): never {
  throw new Corrupt(reason);
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

type Pack = {
  path: string;
  idx: Buffer;
  count: number;
  /** Offset je Eintrag in OID-Reihenfolge. */
  offsets: number[];
  /** Offset → Offset des nächsten Objekts im Pack (beim letzten `Infinity`). */
  ends: Map<number, number>;
  checksum: Buffer;
  /** Größe der Pack-Datei, gesetzt nach der Prüfung beim ersten Öffnen. */
  size?: number;
};

type State = { dirs: string[]; packs: Pack[] };

export function createObjectStore(opts: {
  objectsDir: string;
  objectFormat: ObjectFormat;
}): ObjectStore {
  const format = opts.objectFormat;
  const n = HASH_BYTES[format];
  let loaded = new Map<string, Pack>();
  let state: Promise<State> | undefined;
  const bases = new Map<string, GitObject>();
  let baseBytes = 0;

  async function load(): Promise<State> {
    const dirs = await objectDirs(resolve(opts.objectsDir));
    const next = new Map<string, Pack>();
    for (const dir of dirs) {
      let names: string[];
      try {
        names = await readdir(join(dir, 'pack'));
      } catch (error) {
        if (isMissing(error)) continue;
        throw error;
      }
      for (const name of names.filter((f) => f.startsWith('pack-') && f.endsWith('.idx'))) {
        const idxPath = join(dir, 'pack', name);
        const pack = loaded.get(idxPath) ?? (await loadPack(idxPath, format));
        if (pack !== undefined) next.set(idxPath, pack);
      }
    }
    loaded = next;
    return { dirs, packs: [...next.values()] };
  }

  function remember(key: string, obj: GitObject): void {
    if (bases.has(key) || obj.content.length > BASE_CACHE_BYTES / 8) return;
    bases.set(key, obj);
    baseBytes += obj.content.length;
    for (const [k, v] of bases) {
      if (baseBytes <= BASE_CACHE_BYTES) break;
      bases.delete(k);
      baseBytes -= v.content.length;
    }
  }

  async function find(s: State, oid: string): Promise<GitObject | undefined> {
    const key = Buffer.from(oid, 'hex');
    for (const pack of s.packs) {
      const offset = lookup(pack, key, n);
      if (offset !== undefined) return verified(oid, await readPacked(pack, offset));
    }
    for (const dir of s.dirs) {
      const obj = await readLoose(dir, oid);
      if (obj !== undefined) return verified(oid, obj);
    }
    return undefined;
  }

  function verified(oid: string, obj: GitObject): GitObject {
    const hash = createHash(format)
      .update(`${obj.type} ${obj.content.length}\0`)
      .update(obj.content)
      .digest('hex');
    if (hash !== oid) bad(`hash mismatch: ${hash}`);
    return obj;
  }

  async function readPacked(pack: Pack, offset: number): Promise<GitObject> {
    let fh: number;
    try {
      fh = openSync(pack.path, 'r');
    } catch (error) {
      if (isMissing(error)) throw new Retry(`pack vanished: ${pack.path}`);
      throw error;
    }
    try {
      pack.size ??= verifyPack(fh, pack, n);
      const chain: { key: string; delta: Buffer }[] = [];
      let base: GitObject | undefined;
      for (let at = offset; base === undefined; ) {
        const key = `${pack.path}\0${at}`;
        base = bases.get(key);
        if (base !== undefined) break;
        if (chain.length > MAX_CHAIN) bad('delta chain too long');
        const entry = readEntry(fh, pack, at, n);
        if (entry.base === undefined) {
          base = { type: entry.type, content: entry.data };
          if (chain.length > 0) remember(key, base);
          break;
        }
        chain.push({ key, delta: entry.data });
        // Wie git (`get_delta_base`): Die Basis eines REF_DELTA liegt im selben Pack.
        at =
          typeof entry.base === 'number'
            ? entry.base
            : (lookup(pack, Buffer.from(entry.base, 'hex'), n) ??
              bad(`delta base ${entry.base} not in pack`));
      }
      for (let i = chain.length - 1; i >= 0; i--) {
        const link = chain[i] as (typeof chain)[number];
        base = { type: base.type, content: applyDelta(base.content, link.delta) };
        if (i > 0) remember(link.key, base);
      }
      return base;
    } finally {
      closeSync(fh);
    }
  }

  /** `look` gegen den Stand; findet sie nichts, einmal nach neu eingelesener Pack-Liste. */
  async function attempt<T>(
    oid: string,
    look: (s: State) => Promise<T | undefined>,
  ): Promise<T | undefined> {
    if (!OID[format].test(oid)) throw new BackeError('validation', m.badOid(oid));
    for (let retried = false; ; retried = true) {
      state ??= load();
      const current = state;
      const reload = () => {
        if (state === current) state = undefined;
      };
      try {
        const found = await look(await current);
        if (found !== undefined || retried) return found;
      } catch (error) {
        if (!(error instanceof Corrupt)) {
          reload();
          throw error;
        }
        if (!(error instanceof Retry) || retried) {
          throw new BackeError('unexpected', m.corruptObject(oid), {
            details: { reason: error.message },
          });
        }
      }
      reload();
    }
  }

  return {
    read: (oid) => attempt(oid, (s) => find(s, oid)),
    async has(oid) {
      const present = async (s: State) => {
        const key = Buffer.from(oid, 'hex');
        if (s.packs.some((pack) => lookup(pack, key, n) !== undefined)) return true;
        return (
          s.dirs.some((dir) => existsSync(join(dir, oid.slice(0, 2), oid.slice(2)))) || undefined
        );
      };
      return (await attempt(oid, present)) === true;
    },
  };
}

/** Das Objektverzeichnis und rekursiv seine Alternates, ohne Doppelte. */
async function objectDirs(root: string): Promise<string[]> {
  const dirs: string[] = [];
  const visit = async (dir: string, depth: number): Promise<void> => {
    if (dirs.includes(dir)) return;
    dirs.push(dir);
    const file = join(dir, 'info', 'alternates');
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch (error) {
      if (isMissing(error)) return;
      throw error;
    }
    for (const line of text.split('\n')) {
      if (line === '' || line.startsWith('#')) continue;
      // Pfade in C-Quoting schreibt git selbst nie.
      if (depth >= ALTERNATES_DEPTH || line.startsWith('"')) {
        throw new BackeError('unexpected', m.badAlternates(file), { details: { line, depth } });
      }
      await visit(isAbsolute(line) ? resolve(line) : resolve(dir, line), depth + 1);
    }
  };
  await visit(root, 0);
  return dirs;
}

async function readLoose(dir: string, oid: string): Promise<GitObject | undefined> {
  let raw: Buffer;
  try {
    raw = await readFile(join(dir, oid.slice(0, 2), oid.slice(2)));
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
  const data = inflated(raw);
  const nul = data.subarray(0, 32).indexOf(0);
  const header = /^(blob|tree|commit|tag) (0|[1-9]\d*)$/.exec(data.toString('latin1', 0, nul));
  if (nul < 0 || header === null) bad('loose object header');
  const content = data.subarray(nul + 1);
  if (Number(header[2]) !== content.length) bad('loose object size mismatch');
  return { type: header[1] as ObjectType, content };
}

function inflated(data: Buffer): Buffer {
  try {
    return inflateSync(data);
  } catch (error) {
    return bad(`zlib: ${(error as Error).message}`);
  }
}

async function loadPack(idxPath: string, format: ObjectFormat): Promise<Pack | undefined> {
  const path = `${idxPath.slice(0, -'.idx'.length)}.pack`;
  const fail = (reason: string) =>
    new BackeError('unexpected', m.corruptPack(path), { details: { reason } });
  let idx: Buffer;
  try {
    idx = await readFile(idxPath);
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
  const n = HASH_BYTES[format];
  if (idx.length < 8 + 1024 + 2 * n || idx.readUInt32BE(0) !== 0xff744f63) {
    throw fail('idx is not version 2');
  }
  if (idx.readUInt32BE(4) !== 2) throw fail(`idx version ${idx.readUInt32BE(4)}`);
  const count = idx.readUInt32BE(8 + 255 * 4);
  const offsetsAt = 8 + 1024 + count * (n + 4);
  const largeAt = offsetsAt + count * 4;
  const largeCount = (idx.length - largeAt - 2 * n) / 8;
  // Wie git: höchstens ein 64-Bit-Offset weniger als Objekte.
  if (!Number.isInteger(largeCount) || largeCount < 0 || largeCount > Math.max(count - 1, 0)) {
    throw fail('idx size');
  }
  const sum = createHash(format)
    .update(idx.subarray(0, idx.length - n))
    .digest();
  if (!sum.equals(idx.subarray(idx.length - n))) throw fail('idx checksum mismatch');

  const offsets: number[] = [];
  for (let i = 0; i < count; i++) {
    const word = idx.readUInt32BE(offsetsAt + 4 * i);
    if (word < 0x80000000) {
      offsets.push(word);
      continue;
    }
    const k = word - 0x80000000;
    if (k >= largeCount) throw fail('large offset index out of range');
    const large = idx.readBigUInt64BE(largeAt + 8 * k);
    if (large > BigInt(Number.MAX_SAFE_INTEGER)) throw fail('offset beyond 2^53');
    offsets.push(Number(large));
  }
  const sorted = offsets.toSorted((a, b) => a - b);
  const ends = new Map<number, number>();
  for (const [i, offset] of sorted.entries()) {
    const next = sorted[i + 1] ?? Number.POSITIVE_INFINITY;
    if (offset < 12 || next <= offset) throw fail('offsets overlap');
    ends.set(offset, next);
  }
  const checksum = idx.subarray(idx.length - 2 * n, idx.length - n);
  return { path, idx, count, offsets, ends, checksum };
}

/** Prüft Kopf und Prüfsumme des Packs gegen den Index; liefert die Dateigröße. */
function verifyPack(fh: number, pack: Pack, n: number): number {
  const { size } = fstatSync(fh);
  const head = Buffer.alloc(12);
  const tail = Buffer.alloc(n);
  if (size >= 12 + n) {
    readSync(fh, head, 0, 12, 0);
    readSync(fh, tail, 0, n, size - n);
  }
  const version = head.readUInt32BE(4);
  if (
    head.toString('latin1', 0, 4) !== 'PACK' ||
    (version !== 2 && version !== 3) ||
    head.readUInt32BE(8) !== pack.count ||
    !tail.equals(pack.checksum)
  ) {
    throw new BackeError('unexpected', m.corruptPack(pack.path), {
      details: { reason: 'pack does not match its idx' },
    });
  }
  return size;
}

function lookup(pack: Pack, oid: Buffer, n: number): number | undefined {
  const { idx } = pack;
  const first = oid[0] as number;
  let lo = first === 0 ? 0 : idx.readUInt32BE(8 + 4 * (first - 1));
  let hi = idx.readUInt32BE(8 + 4 * first);
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const at = 8 + 1024 + mid * n;
    const cmp = idx.compare(oid, 0, n, at, at + n);
    if (cmp === 0) return pack.offsets[mid];
    if (cmp < 0) lo = mid + 1;
    else hi = mid;
  }
  return undefined;
}

type Entry =
  | { type: ObjectType; data: Buffer; base?: undefined }
  | { type?: undefined; data: Buffer; base: number | string };

function readEntry(fh: number, pack: Pack, offset: number, n: number): Entry {
  const next = pack.ends.get(offset) ?? bad(`no object at offset ${offset}`);
  const buf = Buffer.allocUnsafe(Math.min(next, (pack.size as number) - n) - offset);
  const bytesRead = readSync(fh, buf, 0, buf.length, offset);
  if (bytesRead !== buf.length) bad('pack truncated');
  let i = 0;
  const byte = () => buf[i++] ?? bad('entry header truncated');
  let c = byte();
  const type = (c >> 4) & 7;
  let size = c & 15;
  for (let shift = 4; c & 0x80; shift += 7) {
    c = byte();
    size += (c & 0x7f) * 2 ** shift;
  }
  let base: number | string | undefined;
  if (type === OFS_DELTA) {
    c = byte();
    let distance = c & 0x7f;
    while (c & 0x80) {
      c = byte();
      distance = (distance + 1) * 128 + (c & 0x7f);
    }
    base = offset - distance;
    if (distance === 0 || base < 12) bad('delta base offset out of range');
  } else if (type === REF_DELTA) {
    base = buf.toString('hex', i, i + n);
    i += n;
  } else if (PACK_TYPES[type] === undefined) {
    bad(`unknown object type ${type}`);
  }
  const data = inflated(buf.subarray(i));
  if (data.length !== size) bad('entry size mismatch');
  return base === undefined ? { type: PACK_TYPES[type] as ObjectType, data } : { data, base };
}

/** Wendet ein git-Delta (Größen, dann Copy- und Insert-Befehle) auf `base` an. */
export function applyDelta(base: Buffer, delta: Buffer): Buffer {
  let i = 0;
  const byte = () => delta[i++] ?? bad('delta truncated');
  const varint = () => {
    let value = 0;
    let c: number;
    let shift = 0;
    do {
      c = byte();
      value += (c & 0x7f) * 2 ** shift;
      shift += 7;
    } while (c & 0x80);
    return value;
  };
  if (varint() !== base.length) bad('delta base size mismatch');
  const size = varint();
  if (size > 2 ** 32) bad('delta target too large');
  const out = Buffer.allocUnsafe(size);
  let o = 0;
  while (i < delta.length) {
    const cmd = byte();
    if (cmd & 0x80) {
      let from = 0;
      let length = 0;
      for (let k = 0; k < 4; k++) if (cmd & (1 << k)) from += byte() * 2 ** (8 * k);
      for (let k = 0; k < 3; k++) if (cmd & (0x10 << k)) length += byte() * 2 ** (8 * k);
      length ||= 0x10000;
      if (from + length > base.length || o + length > size) bad('delta copy out of range');
      base.copy(out, o, from, from + length);
      o += length;
    } else if (cmd !== 0) {
      if (i + cmd > delta.length || o + cmd > size) bad('delta insert out of range');
      delta.copy(out, o, i, i + cmd);
      i += cmd;
      o += cmd;
    } else {
      bad('delta opcode 0');
    }
  }
  if (o !== size) bad('delta target size mismatch');
  return out;
}

function malformed(kind: 'tree' | 'commit'): never {
  throw new BackeError('unexpected', m.malformed(kind));
}

/** Einträge eines Baums in gespeicherter Reihenfolge; Namen als UTF-8. */
export function parseTree(content: Buffer, objectFormat: ObjectFormat): TreeEntry[] {
  const n = HASH_BYTES[objectFormat];
  const entries: TreeEntry[] = [];
  for (let i = 0; i < content.length; ) {
    const space = content.indexOf(0x20, i);
    const nul = space < 0 ? -1 : content.indexOf(0, space + 1);
    const mode = content.toString('latin1', i, space);
    if (nul < 0 || nul + 1 + n > content.length || !/^[0-7]{5,6}$/.test(mode)) {
      malformed('tree');
    }
    entries.push({
      mode: mode.padStart(6, '0'),
      name: content.toString('utf8', space + 1, nul),
      oid: content.toString('hex', nul + 1, nul + 1 + n),
    });
    i = nul + 1 + n;
  }
  return entries;
}

export function parseCommit(content: Buffer, objectFormat: ObjectFormat): Commit {
  const text = content.toString('utf8');
  const split = text.indexOf('\n\n');
  const head = split < 0 ? text.replace(/\n$/, '') : text.slice(0, split);
  const headers: [string, string][] = [];
  for (const line of head.split('\n')) {
    const last = headers.at(-1);
    if (line.startsWith(' ') && last !== undefined) {
      last[1] += `\n${line.slice(1)}`;
      continue;
    }
    const space = line.indexOf(' ');
    if (space <= 0) malformed('commit');
    headers.push([line.slice(0, space), line.slice(space + 1)]);
  }
  const [first] = headers;
  if (first?.[0] !== 'tree') malformed('commit');
  const commit: Commit = {
    tree: first[1],
    parents: headers.filter(([k]) => k === 'parent').map(([, v]) => v),
    headers,
    message: split < 0 ? '' : text.slice(split + 2),
  };
  const gpgsig = headers.find(([k]) => k === SIGNATURE_HEADER[objectFormat])?.[1];
  if (gpgsig !== undefined) commit.gpgsig = gpgsig;
  return commit;
}
