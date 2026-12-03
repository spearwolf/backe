/**
 * Baut git-Objekte im eigenen Prozess (`backe.md §2.26`, Stufe 4): lose Objekte schreiben, einen
 * Baum aus einem Basisbaum und Änderungen ableiten, den Text eines Commits bauen und seine
 * Signatur einsetzen. Startet keine Prozesse; signiert wird außerhalb (`ssh-keygen -Y sign`).
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { type Repo, treeEntries } from './graph.ts';
import type { ObjectFormat, ObjectType } from './objects.ts';
import type { RepoProfile } from './profile.ts';

const SIGNATURE_HEADER = { sha1: 'gpgsig', sha256: 'gpgsig-sha256' } as const;
const TREE = '040000';

/** Objekt-ID von `<type> <länge>\0<body>` im Format des Repos. */
export function objectId(format: ObjectFormat, type: ObjectType, body: Buffer): string {
  return createHash(format).update(`${type} ${body.length}\0`).update(body).digest('hex');
}

/**
 * Legt `body` als loses Objekt ab, wie git es tut: zlib-komprimiert in eine Temp-Datei im
 * Objektverzeichnis (Modus 0444 vor umask), dann per `rename` an `<xx>/<rest>`; ein schon
 * vorhandenes loses Objekt bleibt unberührt. Liefert die Objekt-ID.
 */
export async function writeObject(
  profile: RepoProfile,
  type: ObjectType,
  body: Buffer,
): Promise<string> {
  const oid = objectId(profile.objectFormat, type, body);
  const dir = join(profile.objectsDir, oid.slice(0, 2));
  const file = join(dir, oid.slice(2));
  if (
    await stat(file).then(
      () => true,
      () => false,
    )
  ) {
    return oid;
  }
  await mkdir(dir, { recursive: true });
  const tmp = join(profile.objectsDir, `tmp_obj_${randomBytes(6).toString('hex')}`);
  try {
    const raw = Buffer.concat([Buffer.from(`${type} ${body.length}\0`), body]);
    await writeFile(tmp, deflateSync(raw, { level: 1 }), { mode: 0o444, flag: 'wx' });
    await rename(tmp, file);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
  return oid;
}

/**
 * Eine Änderung am Baum: einen Eintrag setzen (ersetzt Datei wie Teilbaum am Pfad und legt
 * fehlende Verzeichnisse an) oder entfernen — `file` nur einen Eintrag, der kein Baum ist (wie
 * `update-index --force-remove`), `any` auch einen ganzen Teilbaum (wie `rm --cached -r`).
 */
export type TreeEdit =
  | { path: string; mode: string; oid: string }
  | { path: string; remove: 'file' | 'any' };

type Node = { mode: string; oid: string; children?: Map<string, Node> };

/** Wie git sortiert: Namen bytweise, ein Baum so, als endete sein Name auf `/`. */
function sortKey(name: string, node: Node): Buffer {
  return Buffer.from(node.mode === TREE ? `${name}/` : name);
}

/**
 * Wendet `edits` der Reihe nach auf den Baum `base` an (ohne: leerer Baum) und schreibt die
 * geänderten Bäume; unberührte Teilbäume bleiben, wie sie sind. Ein Verzeichnis, das leer wird,
 * fällt weg wie beim `write-tree` aus einem Index. Liefert die ID des neuen Wurzelbaums.
 */
export async function editTree(
  repo: Repo,
  profile: RepoProfile,
  base: string | undefined,
  edits: readonly TreeEdit[],
): Promise<string> {
  const root: Node = { mode: TREE, oid: base ?? '' };
  if (base === undefined) root.children = new Map();

  async function open(node: Node): Promise<Map<string, Node>> {
    // Kanonische Modi wie im Index, aus dem `write-tree` den Baum sonst schriebe.
    node.children ??= new Map(
      (await treeEntries(repo, node.oid)).map((e) => [e.name, { mode: e.mode, oid: e.oid }]),
    );
    return node.children;
  }

  for (const edit of edits) {
    const names = edit.path.split('/');
    const last = names.pop() as string;
    let dir: Node | undefined = root;
    for (const name of names) {
      const children: Map<string, Node> = await open(dir);
      let child = children.get(name);
      if (child?.mode !== TREE) {
        if ('remove' in edit) {
          dir = undefined;
          break;
        }
        child = { mode: TREE, oid: '', children: new Map() };
        children.set(name, child);
      }
      dir = child;
    }
    if (dir === undefined) continue;
    const children = await open(dir);
    if (!('remove' in edit)) children.set(last, { mode: edit.mode, oid: edit.oid });
    else if (edit.remove === 'any' || children.get(last)?.mode !== TREE) children.delete(last);
  }

  /** Schreibt einen geöffneten Baum; leer → `undefined`. */
  async function write(node: Node): Promise<string | undefined> {
    if (node.children === undefined) return node.oid;
    const parts: Buffer[] = [];
    const entries = [...node.children].sort(([a, x], [b, y]) =>
      Buffer.compare(sortKey(a, x), sortKey(b, y)),
    );
    for (const [name, child] of entries) {
      const oid = await write(child);
      if (oid === undefined) continue;
      parts.push(
        Buffer.from(`${child.mode.replace(/^0+/, '')} ${name}\0`),
        Buffer.from(oid, 'hex'),
      );
    }
    if (parts.length === 0 && node !== root) return undefined;
    return writeObject(profile, 'tree', Buffer.concat(parts));
  }
  return (await write(root)) as string;
}

export type CommitFields = {
  tree: string;
  parents: readonly string[];
  /** `Name <mail> <sekunden> <±hhmm>` wie in `git cat-file commit`. */
  author: string;
  committer: string;
  message: string;
};

/** Der Inhalt eines Commit-Objekts ohne Signatur: genau das, was git signiert. */
export function commitPayload(c: CommitFields): Buffer {
  const parents = c.parents.map((p) => `parent ${p}\n`).join('');
  return Buffer.from(
    `tree ${c.tree}\n${parents}author ${c.author}\ncommitter ${c.committer}\n\n${c.message}`,
  );
}

/**
 * Setzt `signature` als Header `gpgsig` (SHA-256: `gpgsig-sha256`) ans Ende der Header von
 * `payload`, jede Folgezeile mit einem Leerzeichen eingerückt — wie `add_header_signature` in git.
 */
export function withSignature(payload: Buffer, signature: string, format: ObjectFormat): Buffer {
  const at = payload.indexOf('\n\n') + 1;
  const lines = signature.replace(/\n$/, '').split('\n');
  const header = Buffer.from(`${SIGNATURE_HEADER[format]} ${lines.join('\n ')}\n`);
  return Buffer.concat([payload.subarray(0, at), header, payload.subarray(at)]);
}
