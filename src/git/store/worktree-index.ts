/**
 * Liest den Index einer Arbeitskopie im eigenen Prozess (`backe.md §2.26`): Pfad, Modus und
 * Blob-ID je Eintrag, Index-Versionen 2 bis 4, und die Baum-IDs, die `write-tree` daraus
 * schriebe. Der Index nennt nur die Blobs, die die Arbeitskopie zuletzt trug; ob eine Datei noch
 * dazu passt, prüft der Aufrufer an ihren Bytes. Startet keine Prozesse und schreibt nichts.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { objectId } from './build.ts';
import type { ObjectFormat } from './objects.ts';
import type { RepoProfile } from './profile.ts';

/** `mode` als Zahl wie im Index (`0o100644`, `0o120000`, …). */
export type IndexEntry = { path: string; mode: number; oid: string };

const HASH_BYTES = { sha1: 20, sha256: 32 } as const;
/** Flags je Eintrag: erweitert (ab Version 3 zwei Bytes mehr), Stufe (≠ 0 bei Konflikten). */
const EXTENDED = 0x4000;
const STAGE = 0x3000;
const SPARSE_DIR = 0o040000;
/** Erweiterungen, ohne die der Index nicht alle Einträge selbst trägt. */
const INCOMPLETE = new Set(['link', 'sdir']);

/**
 * Die Einträge des Index von `profile` in Index-Reihenfolge. `undefined`, wo er fehlt oder nicht
 * für sich allein steht: `GIT_INDEX_FILE` gesetzt, unbekannte Version, geteilter Index (`link`),
 * Sparse-Verzeichnisse, Konflikt-Stufen, abgeschnittene Daten.
 */
export function readIndex(profile: RepoProfile): IndexEntry[] | undefined {
  if (process.env.GIT_INDEX_FILE !== undefined) return undefined;
  let buf: Buffer;
  try {
    buf = readFileSync(join(profile.gitDir, 'index'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  if (buf.length < 12 || buf.toString('latin1', 0, 4) !== 'DIRC') return undefined;
  const version = buf.readUInt32BE(4);
  if (version < 2 || version > 4) return undefined;
  const n = HASH_BYTES[profile.objectFormat];
  const end = buf.length - n;
  const entries: IndexEntry[] = [];
  let at = 12;
  let prev: Buffer = Buffer.alloc(0);
  for (let i = buf.readUInt32BE(8); i > 0; i--) {
    if (at + 42 + n > end) return undefined;
    const mode = buf.readUInt32BE(at + 24);
    const flags = buf.readUInt16BE(at + 40 + n);
    if ((flags & STAGE) !== 0 || mode === SPARSE_DIR) return undefined;
    let name = at + 42 + n + (version >= 3 && (flags & EXTENDED) !== 0 ? 2 : 0);
    let strip = 0;
    if (version === 4) {
      // Wie `decode_varint` in git: Bytes, die vom Ende des vorigen Pfads wegfallen.
      let c = buf[name++] ?? 0;
      strip = c & 0x7f;
      while (c & 0x80) {
        c = buf[name++] ?? 0;
        strip = (strip + 1) * 128 + (c & 0x7f);
      }
    }
    const nul = buf.indexOf(0, name);
    if (nul < 0 || nul >= end || strip > prev.length) return undefined;
    const path =
      version === 4
        ? Buffer.concat([prev.subarray(0, prev.length - strip), buf.subarray(name, nul)])
        : buf.subarray(name, nul);
    entries.push({
      path: path.toString('utf8'),
      mode,
      oid: buf.toString('hex', at + 40, at + 40 + n),
    });
    prev = path;
    // Bis Version 3 auf ein Vielfaches von acht Bytes aufgefüllt, mindestens ein NUL.
    at = version === 4 ? nul + 1 : at + ((nul - at + 8) & ~7);
  }
  while (at + 8 <= end) {
    if (INCOMPLETE.has(buf.toString('latin1', at, at + 4))) return undefined;
    at += 8 + buf.readUInt32BE(at + 4);
  }
  return entries;
}

export type IndexTrees = Map<string, { oid: string; from: number; to: number }>;

/**
 * Je Verzeichnis des Index (`''` = Wurzel) die Baum-ID, die `write-tree` schriebe, und der Bereich
 * seiner Einträge. Der Index liegt schon in der Reihenfolge der Bäume, in der ein Verzeichnis
 * sortiert, als endete sein Name auf `/`; ein Eintrag, den `write-tree` ausließe (`git add -N`),
 * ändert nur die ID, und der Baum kommt aus den Objekten.
 */
export function indexTrees(entries: readonly IndexEntry[], format: ObjectFormat): IndexTrees {
  const trees: IndexTrees = new Map();
  const open = [{ path: '', from: 0, parts: [] as Buffer[] }];
  const top = () => open.at(-1) as (typeof open)[number];
  const close = (to: number): void => {
    const { path, from, parts } = open.pop() as (typeof open)[number];
    const oid = objectId(format, 'tree', Buffer.concat(parts));
    trees.set(path, { oid, from, to });
    const name = path.slice(path.lastIndexOf('/') + 1);
    open.at(-1)?.parts.push(Buffer.from(`40000 ${name}\0`), Buffer.from(oid, 'hex'));
  };
  for (const [i, e] of entries.entries()) {
    const slash = e.path.lastIndexOf('/');
    const parent = slash < 0 ? '' : e.path.slice(0, slash);
    const inside = (dir: string) => dir === '' || parent === dir || parent.startsWith(`${dir}/`);
    while (!inside(top().path)) close(i);
    while (top().path !== parent) {
      const end = parent.indexOf('/', top().path === '' ? 0 : top().path.length + 1);
      open.push({ path: end < 0 ? parent : parent.slice(0, end), from: i, parts: [] });
    }
    top().parts.push(
      Buffer.from(`${e.mode.toString(8)} ${e.path.slice(slash + 1)}\0`),
      Buffer.from(e.oid, 'hex'),
    );
  }
  while (open.length > 0) close(entries.length);
  return trees;
}
