import { createHash } from 'node:crypto';
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { join, relative } from 'node:path';
import { deflateSync } from 'node:zlib';
import fc from 'fast-check';
import { tempDir } from '../../../test/helpers/backlog.ts';
import { catchErrAsync, reasonOf } from '../../../test/helpers/catch.ts';
import { git, gitBytes } from '../exec.ts';
import {
  applyDelta,
  createObjectStore,
  type ObjectFormat,
  type ObjectStore,
  parseCommit,
  parseTree,
} from './objects.ts';

const FORMATS: ObjectFormat[] = ['sha1', 'sha256'];

/** Reproduzierbare, kaum komprimierbare Bytes (xorshift). */
function noise(length: number, seed: number): Buffer {
  const out = Buffer.alloc(length);
  let x = seed;
  for (let i = 0; i < length; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x & 0xff;
  }
  return out;
}

/**
 * fast-import-Strom mit den Commits `from`..`to` auf `main`: wachsende Dateien (Deltas), eine
 * Datei über 64 KiB mit kleinen Änderungen, Seitenzweig mit Merge, Exec-Bit, Symlink, Löschung,
 * annotierter Tag.
 */
function history(from: number, to: number): Buffer {
  const parts: Buffer[] = [];
  const cmd = (line: string) => parts.push(Buffer.from(`${line}\n`));
  const data = (content: Buffer | string) => {
    const bytes = Buffer.from(content);
    parts.push(Buffer.from(`data ${bytes.length}\n`), bytes, Buffer.from('\n'));
  };
  const big = noise(100 * 1024, 7);
  for (let c = from; c <= to; c++) {
    cmd(c === 20 ? 'commit refs/heads/side' : 'commit refs/heads/main');
    cmd(`mark :${c}`);
    cmd(`committer Bäcker <b@example.org> ${1_700_000_000 + c} +0100`);
    data(`Änderung ${c}\n\nZeile zwei\n`);
    if (c === from && from > 1) cmd('from refs/heads/main^0');
    else if (c === 20) cmd('from :10');
    else if (c === 21) cmd('from :19');
    if (c === 21) cmd('merge :20');
    cmd(`M 100644 inline issues/${c % 7}/issue.md`);
    data(Array.from({ length: c * 20 }, (_, j) => `${c % 7}:${j} Text der Zeile ${j}`).join('\n'));
    if (c % 5 === 0) {
      cmd('M 100644 inline big.bin');
      const changed = Buffer.from(big);
      changed.writeUInt32BE(c, (997 * c) % (big.length - 4));
      data(changed);
    }
    if (c === 3) {
      cmd('M 100755 inline run.sh');
      data('#!/bin/sh\n');
      cmd('M 120000 inline link');
      data('run.sh');
    }
    if (c === 30) cmd('D run.sh');
  }
  if (from === 1) {
    cmd('tag v1');
    cmd('from :15');
    cmd('tagger Bäcker <b@example.org> 1700000000 +0100');
    data('Version 1\n');
  }
  return Buffer.concat(parts);
}

async function repo(format: ObjectFormat, unpackLimit = 100): Promise<string> {
  const dir = await tempDir();
  await git(['init', '-q', '-b', 'main', `--object-format=${format}`, dir], { cwd: dir });
  await git(['-c', `fastimport.unpackLimit=${unpackLimit}`, 'fast-import', '--quiet'], {
    cwd: dir,
    input: history(1, 60),
  });
  return dir;
}

/** Weitere Commits; unter 100 Objekten schreibt fast-import sie lose. */
async function more(dir: string, from: number, to: number): Promise<void> {
  await git(['fast-import', '--quiet'], { cwd: dir, input: history(from, to) });
}

const objectsOf = (dir: string) => join(dir, '.git', 'objects');
const storeOf = (dir: string, format: ObjectFormat) =>
  createObjectStore({ objectsDir: objectsOf(dir), objectFormat: format });

type Raw = { type: string; content: Buffer };

/** Alle Objekte samt Alternates, wie `git cat-file` sie liefert. */
async function catAll(dir: string): Promise<Map<string, Raw>> {
  const { stdout } = await gitBytes(['cat-file', '--batch-all-objects', '--batch'], { cwd: dir });
  const all = new Map<string, Raw>();
  for (let i = 0; i < stdout.length; ) {
    const nl = stdout.indexOf(10, i);
    const [oid = '', type = '', size = ''] = stdout.toString('latin1', i, nl).split(' ');
    const end = nl + 1 + Number(size);
    all.set(oid, { type, content: stdout.subarray(nl + 1, end) });
    i = end + 1;
  }
  return all;
}

/**
 * Liest jedes Objekt aus `dir` über den Store und vergleicht Typ und Inhalt mit `cat-file`; `has`
 * kennt jedes davon und kein anderes.
 */
async function expectSame(dir: string, store: ObjectStore): Promise<Map<string, Raw>> {
  const all = await catAll(dir);
  const wrong: string[] = [];
  for (const [oid, want] of all) {
    const got = await store.read(oid);
    if (got?.type !== want.type || !got.content.equals(want.content)) wrong.push(oid);
    if (!(await store.has(oid))) wrong.push(oid);
  }
  expect(all.size).toBeGreaterThan(100);
  expect(wrong).toEqual([]);
  expect(await store.has('0'.repeat([...all.keys()][0]?.length ?? 40))).toBe(false);
  return all;
}

async function packFiles(dir: string, ext: string): Promise<string[]> {
  const packDir = join(objectsOf(dir), 'pack');
  return (await readdir(packDir)).filter((f) => f.endsWith(ext)).map((f) => join(packDir, f));
}

const repack = (dir: string, ...extra: string[]) =>
  git([...extra, 'repack', '-q', '-adf', '--depth=50', '--window=50'], { cwd: dir });

const STATES: Record<string, (dir: string) => Promise<unknown>> = {
  'pack from fast-import': async () => {},
  'loose objects only': async () => {},
  'after gc': (dir) => git(['gc', '-q'], { cwd: dir }),
  'after repack -adf --depth=50': (dir) => repack(dir),
  'after repack with REF_DELTA': (dir) => repack(dir, '-c', 'repack.useDeltaBaseOffset=false'),
  'mixed: loose objects after a repack': async (dir) => {
    await repack(dir);
    await more(dir, 61, 64);
  },
  '8-byte offsets in the idx': async (dir) => {
    await repack(dir);
    const [pack = ''] = await packFiles(dir, '.pack');
    const idx = pack.replace(/\.pack$/, '.idx');
    const tmp = join(dir, 'large.idx');
    // Jedes Objekt hinter dem ersten bekommt einen 64-Bit-Offset; mehr liest git selbst nicht.
    await git(['index-pack', '--index-version=2,12', '-o', tmp, pack], { cwd: dir });
    expect((await readFile(tmp)).length).toBeGreaterThan((await readFile(idx)).length);
    await rm(idx, { force: true });
    await rename(tmp, idx);
  },
};

describe.each(FORMATS)('object store (%s)', (format) => {
  test.each(Object.keys(STATES))('reads every object like cat-file: %s', async (state) => {
    const dir = await repo(format, state === 'loose objects only' ? 100_000 : 100);
    await (STATES[state] as (dir: string) => Promise<unknown>)(dir);
    if (state === 'loose objects only') expect(await packFiles(dir, '.pack')).toEqual([]);
    await expectSame(dir, storeOf(dir, format));
  });

  test('repack builds real delta chains', async () => {
    const dir = await repo(format);
    await repack(dir);
    const [pack = ''] = await packFiles(dir, '.pack');
    const { stdout } = await git(['verify-pack', '-v', pack], { cwd: dir });
    const depths = [...stdout.matchAll(/^chain length = (\d+):/gm)].map((m) => Number(m[1]));
    expect(Math.max(...depths)).toBeGreaterThanOrEqual(8);
  });

  test('parseTree matches ls-tree and parseCommit matches log', async () => {
    const dir = await repo(format);
    await repack(dir);
    const store = storeOf(dir, format);
    const all = await catAll(dir);

    const log = (await git(['log', '--all', '--format=%H %T %P'], { cwd: dir })).stdout;
    const commits = log.trim().split('\n');
    for (const line of commits) {
      const [oid = '', tree, ...parents] = line.split(' ').filter(Boolean);
      const content = (all.get(oid) as Raw).content;
      const commit = parseCommit(content, format);
      expect(commit).toMatchObject({ tree, parents });
      expect(serialize(commit.headers, commit.message)).toBe(content.toString('utf8'));
    }

    // Rekursiv ab den Wurzelbäumen jedes zehnten Commits, gegen `ls-tree -r -t`.
    for (const line of commits.filter((_, i) => i % 10 === 0)) {
      const [, root = ''] = line.split(' ');
      const { stdout } = await git(['ls-tree', '-r', '-t', '-z', root], { cwd: dir });
      const want = stdout
        .split('\0')
        .filter(Boolean)
        .map((e) => {
          const [meta = '', path] = e.split('\t');
          const [mode, , oid] = meta.split(' ');
          return `${mode} ${oid} ${path}`;
        });
      expect(await walk(store, format, root, '')).toEqual(want);
    }
  });

  test('parseCommit keeps multi-line signature headers', async () => {
    const dir = await repo(format);
    const header = format === 'sha1' ? 'gpgsig' : 'gpgsig-sha256';
    const sig = '-----BEGIN SSH SIGNATURE-----\nU1NIU0lH\n-----END SSH SIGNATURE-----';
    const tree = (await git(['rev-parse', 'main^{tree}'], { cwd: dir })).stdout.trim();
    const parent = (await git(['rev-parse', 'main'], { cwd: dir })).stdout.trim();
    const text = [
      `tree ${tree}`,
      `parent ${parent}`,
      'author Bäcker <b@example.org> 1700000000 +0100',
      'committer Bäcker <b@example.org> 1700000000 +0100',
      `${header} ${sig.replaceAll('\n', '\n ')}`,
      '',
      'Signiert\n',
    ].join('\n');
    const oid = (
      await git(['hash-object', '-t', 'commit', '-w', '--stdin'], { cwd: dir, input: text })
    ).stdout.trim();
    const got = await storeOf(dir, format).read(oid);
    const commit = parseCommit(got?.content as Buffer, format);
    expect(commit).toMatchObject({ tree, parents: [parent], gpgsig: sig, message: 'Signiert\n' });
    expect(serialize(commit.headers, commit.message)).toBe(text);
    expect(parseCommit(Buffer.from(`tree ${tree}\n`), format)).toMatchObject({ message: '' });
  });

  test('a long-lived store follows new objects, repack, prune and fetch', async () => {
    const dir = await repo(format);
    const store = storeOf(dir, format);
    const first = await expectSame(dir, store);

    // Neue lose Objekte findet der Store ohne Neueinlesen.
    await more(dir, 61, 64);
    await expectSame(dir, store);
    // Ein inkrementelles Repack packt sie in ein neues Pack und löscht die losen.
    await git(['repack', '-q', '-d'], { cwd: dir });
    await expectSame(dir, store);
    // Ein volles Repack ersetzt alle Packs, prune räumt auf: das gelesene Pack ist weg.
    await more(dir, 65, 68);
    await git(['repack', '-q', '-ad'], { cwd: dir });
    await git(['prune'], { cwd: dir });
    const after = await expectSame(dir, store);
    expect([...first.keys()].every((oid) => after.has(oid))).toBe(true);

    // Ein Repack ohne neue Objekte ersetzt genau das Pack, aus dem der Store liest.
    const [old = ''] = await packFiles(dir, '.pack');
    await git(['repack', '-q', '-adf', '--window=0'], { cwd: dir });
    expect(await packFiles(dir, '.pack')).not.toContain(old);
    await expectSame(dir, store);

    // Fetch bringt ein Pack mit; der Store sucht nach einem Fehlgriff erneut.
    const other = await repo(format);
    await more(other, 61, 200);
    // Ohne Auto-Maintenance: Ihr abgelöster Prozess legt `objects/maintenance.lock` an, während
    // der Test schon aufräumt.
    await git(['-c', 'maintenance.auto=false', 'fetch', '-q', other, 'main:refs/heads/fetched'], {
      cwd: dir,
    });
    const tip = (await git(['rev-parse', 'fetched'], { cwd: dir })).stdout.trim();
    expect(await store.has(tip)).toBe(true);
    expect((await store.read(tip))?.type).toBe('commit');
    if (process.platform === 'linux') expect(await openPacks()).toEqual([]);
  });

  test('alternates: --reference clone, relative paths, comments, nesting', async () => {
    const src = await repo(format);
    await repack(src);
    const dst = await tempDir();
    await git(['clone', '-q', '--no-local', '--reference', src, src, dst], { cwd: dst });
    await more(dst, 61, 63);
    expect(await readFile(join(objectsOf(dst), 'info', 'alternates'), 'utf8')).toContain(src);
    const all = await expectSame(dst, storeOf(dst, format));

    const nested = await tempDir();
    await git(['init', '-q', '-b', 'main', `--object-format=${format}`, nested], { cwd: nested });
    const rel = relative(objectsOf(nested), objectsOf(dst));
    await writeFile(join(objectsOf(nested), 'info', 'alternates'), `# Kommentar\n\n${rel}\n`);
    const store = storeOf(nested, format);
    for (const [oid, want] of all)
      expect((await store.read(oid))?.content.equals(want.content)).toBe(true);
  });
});

/** Pfade unter `tree` rekursiv, im Format von `ls-tree -r -t`: `<mode> <oid> <pfad>`. */
async function walk(store: ObjectStore, format: ObjectFormat, oid: string, prefix: string) {
  const out: string[] = [];
  const tree = await store.read(oid);
  for (const e of parseTree(tree?.content as Buffer, format)) {
    out.push(`${e.mode} ${e.oid} ${prefix}${e.name}`);
    if (e.mode === '040000') out.push(...(await walk(store, format, e.oid, `${prefix}${e.name}/`)));
  }
  return out;
}

function serialize(headers: [string, string][], message: string): string {
  return `${headers.map(([k, v]) => `${k} ${v.replaceAll('\n', '\n ')}`).join('\n')}\n\n${message}`;
}

/** Offene Dateideskriptoren dieses Prozesses auf Pack-Dateien. */
async function openPacks(): Promise<string[]> {
  const targets = await Promise.all(
    (await readdir('/proc/self/fd')).map((fd) => readlink(`/proc/self/fd/${fd}`).catch(() => '')),
  );
  return targets.filter((t) => t.endsWith('.pack'));
}

// --- Handgebaute Packs und Deltas ---

const hashOf = (format: ObjectFormat, data: Buffer) => createHash(format).update(data).digest();
const oidOf = (format: ObjectFormat, type: string, content: Buffer) =>
  hashOf(format, Buffer.concat([Buffer.from(`${type} ${content.length}\0`), content])).toString(
    'hex',
  );

function varint(value: number): number[] {
  const out: number[] = [];
  for (let v = value; ; v = Math.floor(v / 128)) {
    if (v < 128) return [...out, v];
    out.push((v & 0x7f) | 0x80);
  }
}

type Op = { copy: [number, number]; full?: boolean } | { insert: Buffer };

/** Delta aus Copy- und Insert-Befehlen; `full` schreibt auch Null-Bytes der Felder aus. */
function encodeDelta(baseLength: number, ops: Op[]): Buffer {
  const out = [...varint(baseLength), ...varint(expected(Buffer.alloc(baseLength), ops).length)];
  for (const op of ops) {
    if ('insert' in op) {
      for (let i = 0; i < op.insert.length; i += 127) {
        const chunk = op.insert.subarray(i, i + 127);
        out.push(chunk.length, ...chunk);
      }
      continue;
    }
    const [from, length] = op.copy;
    const size = length === 0x10000 && !op.full ? 0 : length;
    let cmd = 0x80;
    const args: number[] = [];
    for (let k = 0; k < 4; k++) {
      const b = Math.floor(from / 2 ** (8 * k)) & 0xff;
      if (b || op.full) {
        cmd |= 1 << k;
        args.push(b);
      }
    }
    for (let k = 0; k < 3; k++) {
      const b = Math.floor(size / 2 ** (8 * k)) & 0xff;
      if (b || op.full) {
        cmd |= 0x10 << k;
        args.push(b);
      }
    }
    out.push(cmd, ...args);
  }
  return Buffer.from(out);
}

/** Referenz: was ein Delta aus `ops` über `base` ergeben muss. */
function expected(base: Buffer, ops: Op[]): Buffer {
  return Buffer.concat(
    ops.map((op) =>
      'insert' in op ? op.insert : base.subarray(op.copy[0], op.copy[0] + op.copy[1]),
    ),
  );
}

function packEntry(type: number, payload: Buffer, extra: number[] = [], size = payload.length) {
  const head: number[] = [];
  let byte = (type << 4) | (size & 15);
  for (let rest = Math.floor(size / 16); rest > 0; rest = Math.floor(rest / 128)) {
    head.push(byte | 0x80);
    byte = rest & 0x7f;
  }
  head.push(byte);
  return Buffer.concat([Buffer.from([...head, ...extra]), deflateSync(payload)]);
}

/** Schreibt ein Pack mit `.idx` Version 2 (CRC-Spalte leer, git liest sie beim Lesen nicht). */
async function writePack(
  objectsDir: string,
  format: ObjectFormat,
  entries: { oid: string; bytes: Buffer }[],
): Promise<string> {
  const header = Buffer.alloc(12);
  header.write('PACK', 'latin1');
  header.writeUInt32BE(2, 4);
  header.writeUInt32BE(entries.length, 8);
  let offset = 12;
  const items = entries.map((e) => {
    const item = { oid: Buffer.from(e.oid, 'hex'), offset };
    offset += e.bytes.length;
    return item;
  });
  const body = Buffer.concat([header, ...entries.map((e) => e.bytes)]);
  const sum = hashOf(format, body);
  items.sort((a, b) => Buffer.compare(a.oid, b.oid));
  const fanout = Buffer.alloc(1024);
  for (let b = 0; b < 256; b++) {
    fanout.writeUInt32BE(items.filter((it) => (it.oid[0] as number) <= b).length, 4 * b);
  }
  const offsets = Buffer.alloc(4 * items.length);
  for (const [i, it] of items.entries()) offsets.writeUInt32BE(it.offset, 4 * i);
  const idx = Buffer.concat([
    Buffer.from([0xff, 0x74, 0x4f, 0x63, 0, 0, 0, 2]),
    fanout,
    ...items.map((it) => it.oid),
    Buffer.alloc(4 * items.length),
    offsets,
    sum,
  ]);
  const name = join(objectsDir, 'pack', `pack-${sum.toString('hex')}`);
  await mkdir(join(objectsDir, 'pack'), { recursive: true });
  await writeFile(`${name}.pack`, Buffer.concat([body, sum]));
  await writeFile(`${name}.idx`, Buffer.concat([idx, hashOf(format, idx)]));
  return name;
}

async function emptyRepo(format: ObjectFormat = 'sha1'): Promise<string> {
  const dir = await tempDir();
  await git(['init', '-q', '-b', 'main', `--object-format=${format}`, dir], { cwd: dir });
  return dir;
}

async function hashObject(dir: string, content: Buffer | string): Promise<string> {
  return (await git(['hash-object', '-w', '--stdin'], { cwd: dir, input: content })).stdout.trim();
}

describe.each(FORMATS)('hand-built packs (%s)', (format) => {
  const n = format === 'sha1' ? 20 : 32;

  test('REF_DELTA chains inside a pack; like git, a base outside the pack is an error', async () => {
    const dir = await emptyRepo(format);
    const base = Buffer.from('Basis\n'.repeat(50));
    const versions: Buffer[] = [base];
    const oids = [oidOf(format, 'blob', base)];
    const deltas: Buffer[] = [];
    for (const word of ['eins', 'zwei', 'drei']) {
      const prev = versions.at(-1) as Buffer;
      const ops: Op[] = [{ copy: [0, prev.length] }, { insert: Buffer.from(`${word}\n`) }];
      deltas.push(encodeDelta(prev.length, ops));
      versions.push(expected(prev, ops));
      oids.push(oidOf(format, 'blob', versions.at(-1) as Buffer));
    }
    const ref = (i: number) => ({
      oid: oids[i] as string,
      bytes: packEntry(7, deltas[i - 1] as Buffer, [...Buffer.from(oids[i - 1] as string, 'hex')]),
    });
    await writePack(objectsOf(dir), format, [
      ref(3),
      ref(1),
      { oid: oids[0] as string, bytes: packEntry(3, base) },
      ref(2),
    ]);
    const store = storeOf(dir, format);
    for (const [i, oid] of oids.entries()) {
      expect((await store.read(oid))?.content.equals(versions[i] as Buffer)).toBe(true);
      // git liest das handgebaute Pack genauso.
      const { stdout } = await gitBytes(['cat-file', 'blob', oid], { cwd: dir });
      expect(stdout.equals(versions[i] as Buffer)).toBe(true);
    }

    // Basis lose, Delta in einem eigenen Pack: git meldet das Objekt als beschädigt, der Store auch.
    const other = await emptyRepo(format);
    await hashObject(other, base);
    await writePack(objectsOf(other), format, [ref(1)]);
    const r = await git(['cat-file', 'blob', oids[1] as string], {
      cwd: other,
      okExitCodes: [128],
    });
    expect(r.stderr).toContain('corrupt');
    const err = await catchErrAsync(() => storeOf(other, format).read(oids[1] as string));
    expect(reasonOf(err)).toContain('not in pack');
  });

  const x = Buffer.from('x');
  test.each<[string, (oid: string) => Buffer[]]>([
    ['unknown object type 5', () => [packEntry(5, x)]],
    ['delta chain too long', (oid) => [packEntry(7, x, [...Buffer.from(oid, 'hex')])]],
    ['delta base offset out of range', () => [packEntry(6, x, [0x7f])]],
    ['no object at offset', () => [packEntry(3, Buffer.from('y')), packEntry(6, x, [1])]],
    ['entry size mismatch', () => [packEntry(3, x, [], 2)]],
    ['hash mismatch', () => [packEntry(3, Buffer.from('anders'))]],
    ['zlib', () => [Buffer.from([0x31, 0x78, 0x78])]],
    ['not in pack', () => [packEntry(7, x, Array(n).fill(0xab))]],
  ])('a pack entry fails: %s', async (reason, entries) => {
    const dir = await emptyRepo(format);
    const oid = oidOf(format, 'blob', x);
    // Das letzte Element trägt die gesuchte OID, die übrigen nur Platzhalter.
    const bytes = entries(oid);
    await writePack(
      objectsOf(dir),
      format,
      bytes.map((b, i) => ({
        oid: i === bytes.length - 1 ? oid : oidOf(format, 'blob', Buffer.from(`${i}`)),
        bytes: b,
      })),
    );
    const err = await catchErrAsync(() => storeOf(dir, format).read(oid));
    expect(err.code).toBe('unexpected');
    expect(err.message).toContain(oid);
    expect(reasonOf(err)).toContain(reason);
  });
});

describe('object store errors', () => {
  test('a malformed or unknown oid', async () => {
    const dir = await emptyRepo();
    const store = storeOf(dir, 'sha1');
    expect((await catchErrAsync(() => store.read('HEAD'))).code).toBe('validation');
    expect(await store.read('0'.repeat(40))).toBeUndefined();
    expect(
      await createObjectStore({ objectsDir: join(dir, 'nope'), objectFormat: 'sha1' }).read(
        '0'.repeat(40),
      ),
    ).toBeUndefined();
  });

  test.each([
    ['zlib', Buffer.from('kein zlib')],
    ['hash mismatch', deflateSync('blob 6\0anders')],
    ['loose object size mismatch', deflateSync('blob 5\0abc')],
    ['loose object header', deflateSync('weird 3\0abc')],
    ['loose object header', deflateSync('blob 3 abc')],
  ])('a broken loose object fails: %s', async (reason, bytes) => {
    const dir = await emptyRepo();
    const oid = await hashObject(dir, 'abc');
    const file = join(objectsOf(dir), oid.slice(0, 2), oid.slice(2));
    await rm(file, { force: true });
    await writeFile(file, bytes);
    const err = await catchErrAsync(() => storeOf(dir, 'sha1').read(oid));
    expect(err.code).toBe('unexpected');
    expect(reasonOf(err)).toContain(reason);
  });

  test('a truncated pack fails, also when it shrinks while the store lives', async () => {
    const dir = await repo('sha1');
    await repack(dir);
    const all = [...(await catAll(dir)).keys()];
    const [pack = ''] = await packFiles(dir, '.pack');
    const store = storeOf(dir, 'sha1');
    await expectSame(dir, store);
    // Die Prüfung beim ersten Öffnen ist vorbei; jetzt fehlen dem Pack die letzten Objekte.
    await chmod(pack, 0o644);
    await truncate(pack, 2000);
    const errors = await Promise.all(all.map((oid) => store.read(oid).catch(String)));
    expect(errors.some((e) => typeof e === 'string' && e.includes('beschädigt'))).toBe(true);
    // Ein frischer Store merkt es an Kopf und Prüfsumme.
    for (const size of [2000, 10]) {
      await truncate(pack, size);
      const err = await catchErrAsync(() => storeOf(dir, 'sha1').read(all[0] as string));
      expect(reasonOf(err)).toBe('pack does not match its idx');
    }
  });

  test.each([
    ['idx is not version 2', (idx: Buffer) => idx.fill(0, 0, 4)],
    ['idx version 3', (idx: Buffer) => idx.writeUInt32BE(3, 4)],
    ['idx size', (idx: Buffer) => idx.subarray(0, idx.length - 3)],
    ['idx checksum mismatch', (idx: Buffer) => idx.fill(0, idx.length - 4)],
  ])('a broken idx fails: %s', async (reason, change) => {
    const dir = await emptyRepo();
    const content = Buffer.from('x');
    const oid = oidOf('sha1', 'blob', content);
    const idxPath = `${await writePack(objectsOf(dir), 'sha1', [{ oid, bytes: packEntry(3, content) }])}.idx`;
    const idx = await readFile(idxPath);
    const changed = change(idx);
    await rm(idxPath, { force: true });
    await writeFile(idxPath, Buffer.isBuffer(changed) ? changed : idx);
    const err = await catchErrAsync(() => storeOf(dir, 'sha1').read(oid));
    expect(err.code).toBe('unexpected');
    expect(reasonOf(err)).toBe(reason);
  });

  test('alternates nested too deep or quoted are refused', async () => {
    const dirs = await Promise.all(Array.from({ length: 7 }, () => tempDir()));
    for (const [i, dir] of dirs.entries()) {
      const next = dirs[i + 1];
      if (next === undefined) break;
      await mkdir(join(dir, 'info'));
      await writeFile(join(dir, 'info', 'alternates'), `${next}\n`);
    }
    const deep = createObjectStore({ objectsDir: dirs[0] as string, objectFormat: 'sha1' });
    expect((await catchErrAsync(() => deep.read('0'.repeat(40)))).code).toBe('unexpected');
    const ok = createObjectStore({ objectsDir: dirs[1] as string, objectFormat: 'sha1' });
    expect(await ok.read('0'.repeat(40))).toBeUndefined();

    await writeFile(join(dirs[5] as string, 'info', 'alternates'), '"/quoted"\n');
    const quoted = createObjectStore({ objectsDir: dirs[5] as string, objectFormat: 'sha1' });
    expect((await catchErrAsync(() => quoted.read('0'.repeat(40)))).message).toContain(
      'alternates',
    );
  });
});

describe('applyDelta', () => {
  const op = (base: Uint8Array): fc.Arbitrary<Op> =>
    fc.oneof(
      fc.tuple(fc.nat(base.length - 1), fc.nat(base.length), fc.boolean()).map(
        ([from, len, full]): Op => ({
          copy: [from, Math.max(1, Math.min(len, base.length - from))],
          full,
        }),
      ),
      fc.uint8Array({ minLength: 1, maxLength: 300 }).map((b) => ({ insert: Buffer.from(b) })),
    );

  test('copy and insert commands rebuild the target', () => {
    fc.assert(
      fc.property(
        fc
          .uint8Array({ minLength: 1, maxLength: 2000 })
          .chain((base) =>
            fc.tuple(fc.constant(Buffer.from(base)), fc.array(op(base), { maxLength: 30 })),
          ),
        ([base, ops]) => {
          expect(applyDelta(base, encodeDelta(base.length, ops)).equals(expected(base, ops))).toBe(
            true,
          );
        },
      ),
    );
  });

  test('a copy of size 0x10000 and three-byte offsets', () => {
    const base = noise(0x30000, 3);
    const ops: Op[] = [{ copy: [0x10203, 0x10000] }, { copy: [0x20000, 0x10000], full: true }];
    expect(applyDelta(base, encodeDelta(base.length, ops)).equals(expected(base, ops))).toBe(true);
  });

  test.each([
    ['delta base size mismatch', Buffer.from([2, 1, 1, 0x61])],
    ['delta truncated', Buffer.from([3, 0x80])],
    ['delta target too large', Buffer.from([3, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01])],
    ['delta opcode 0', Buffer.from([3, 1, 0])],
    ['delta copy out of range', Buffer.from([3, 4, 0x91, 1, 3])],
    ['delta insert out of range', Buffer.from([3, 1, 2, 0x61, 0x62])],
    ['delta target size mismatch', Buffer.from([3, 2, 1, 0x61])],
  ])('%s', (reason, delta) => {
    expect(() => applyDelta(Buffer.from('abc'), delta)).toThrow(reason);
  });
});

describe('parsers', () => {
  const oid = 'a'.repeat(40);
  test.each([
    ['no space', Buffer.from('100644')],
    ['bad mode', Buffer.from(`10x644 f\0${'\0'.repeat(20)}`)],
    ['short oid', Buffer.from('100644 f\0abc')],
  ])('parseTree refuses a malformed tree: %s', (_, content) => {
    expect(() => parseTree(content, 'sha1')).toThrow('tree');
  });

  test.each([
    ['tree not first', `parent ${oid}\ntree ${oid}\n\nx`],
    ['header without value', `tree ${oid}\nbroken\n\nx`],
    ['continuation first', ' x\n\nx'],
  ])('parseCommit refuses a malformed commit: %s', (_, text) => {
    expect(() => parseCommit(Buffer.from(text), 'sha1')).toThrow('commit');
  });
});
