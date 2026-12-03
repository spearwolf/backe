import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { compareCodeUnits } from '../core/compare.ts';
import { parseIssuePath } from '../store/layout.ts';
import type { SourceEntry, TreeSource } from '../store/source.ts';
import { git } from './exec.ts';
import { listFiles, readBlobs, storeOf } from './history.ts';
import { objectId } from './store/build.ts';
import { peel, treeEntries } from './store/graph.ts';
import { openRepo } from './store/profile.ts';
import { indexTrees, readIndex } from './store/worktree-index.ts';

/** Was `loadSnapshotFrom` fast immer liest; kommt in einem einzigen `cat-file --batch` vorab. */
const PRELOAD_DIRS = ['.backe/', 'users/', 'projects/', 'sprints/', 'repos/'];
/** Wie `readBlobs`: Replace-Refs schieben keine anderen Objekte unter. */
const ENV = { GIT_NO_REPLACE_OBJECTS: '1' } as const;
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MISSING = new Set(['ENOENT', 'ENOTDIR', 'EISDIR']);

function wanted(path: string): boolean {
  return (
    path === '.gitattributes' ||
    PRELOAD_DIRS.some((d) => path.startsWith(d)) ||
    parseIssuePath(path) !== undefined
  );
}

/**
 * Quelle über den Baum von `rev`, ohne Arbeitsbaum. Ein `ls-tree` liefert die Struktur, die
 * Entitätsdateien (alles, was `loadSnapshotFrom` liest) kommen gesammelt in einem Aufruf; alle
 * übrigen Pfade bei Bedarf und danach aus dem Cache. `rev` wird einmal zum Baum aufgelöst, ein
 * später bewegter Ref ändert die Quelle nicht.
 */
export async function gitTreeSource(wc: string, rev: string): Promise<TreeSource> {
  // Eine volle ID bewegt sich nicht; sie steht selbst für ihren Baum.
  const tree = OID.test(rev)
    ? rev
    : (
        await git(['rev-parse', '--verify', '--end-of-options', `${rev}^{tree}`], {
          cwd: wc,
          env: ENV,
        })
      ).stdout.trim();

  // Blob-ID je Pfad: Gelesen wird über die ID, nicht über `<baum>:<pfad>`, das jeden Pfad erneut
  // durch die Bäume auflösen müsste.
  const files = new Map<string, string>();
  for (const { mode, type, oid, name: path } of await listFiles(wc, tree)) {
    // Symlinks und Submodule sieht auch ein Dateisystem-Lauf nicht als Dateien.
    if (type === 'blob' && mode !== '120000') files.set(path, oid);
  }

  const cache = new Map<string, Buffer | null>();
  const preload = [...files].filter(([path]) => wanted(path)).map(([, oid]) => oid);
  for (const [oid, content] of await readBlobs(wc, preload)) cache.set(oid, content);

  return blobSource(files, async (oid) => {
    if (!cache.has(oid)) {
      for (const [o, content] of await readBlobs(wc, [oid])) cache.set(o, content);
    }
    return cache.get(oid) ?? undefined;
  });
}

/**
 * Quelle über den Baum von `rev` wie `gitTreeSource`, aber ohne ihn auszupacken, wo Index und
 * Arbeitsbaum ihn schon tragen (backe.md §2.26). Aus den Einträgen des Index berechnet sie die
 * Baum-IDs, die `write-tree` schriebe; ein Teilbaum mit derselben ID wie in `rev` kommt aus dem
 * Index, nur ein abweichender aus den Objekten. Eine Datei liest sie aus dem Arbeitsbaum, wenn
 * deren Bytes die Blob-ID treffen, sonst den Blob. So liefert sie genau den Stand von `rev`, gleich
 * ob vorgemerkte oder ungesicherte Änderungen, Filter, Zeilenenden, `assume-unchanged` oder
 * `skip-worktree` Index und Arbeitsbaum davon abweichen lassen. Ohne Store, ohne lesbaren Index
 * (`readIndex`) oder für `rev` ohne volle ID bleibt es bei `gitTreeSource`.
 */
export async function headSource(wc: string, rev: string): Promise<TreeSource> {
  const profile = openRepo(wc);
  const repo = storeOf(wc);
  const entries = profile && readIndex(profile);
  const tree = repo && OID.test(rev) ? await peel(repo, rev, 'tree') : undefined;
  if (profile === undefined || repo === undefined || entries === undefined || tree === undefined) {
    return gitTreeSource(wc, rev);
  }
  const files = new Map<string, string>();
  const trees = indexTrees(entries, profile.objectFormat);
  const visit = async (oid: string, dir: string): Promise<void> => {
    const known = trees.get(dir);
    if (known?.oid === oid) {
      for (const e of entries.slice(known.from, known.to)) {
        if ((e.mode & 0o170000) === 0o100000) files.set(e.path, e.oid);
      }
      return;
    }
    for (const e of await treeEntries(repo, oid)) {
      const path = dir === '' ? e.name : `${dir}/${e.name}`;
      if (e.type === 'tree') await visit(e.oid, path);
      else if (e.type === 'blob' && e.mode !== '120000') files.set(path, e.oid);
    }
  };
  await visit(tree, '');

  return blobSource(files, async (oid, path) => {
    const bytes = await readFile(join(wc, path)).catch((error: unknown) => {
      if (MISSING.has((error as NodeJS.ErrnoException).code ?? '')) return undefined;
      throw error;
    });
    if (bytes !== undefined && objectId(profile.objectFormat, 'blob', bytes) === oid) return bytes;
    return (await readBlobs(wc, [oid])).get(oid) ?? undefined;
  });
}

/** Quelle über die Dateien `files` (Pfad → Blob-ID); Verzeichnisse ergeben sich aus den Pfaden. */
function blobSource(
  files: ReadonlyMap<string, string>,
  read: (oid: string, path: string) => Promise<Buffer | undefined>,
): TreeSource {
  const dirs = new Map<string, Map<string, boolean>>([['', new Map()]]);
  for (const path of files.keys()) {
    const segments = path.split('/');
    let dir = '';
    for (const [i, name] of segments.entries()) {
      const isDir = i < segments.length - 1;
      const children = dirs.get(dir) ?? new Map<string, boolean>();
      dirs.set(dir, children);
      children.set(name, isDir);
      dir = dir === '' ? name : `${dir}/${name}`;
    }
  }
  return {
    async list(dir) {
      const children = dirs.get(dir);
      if (!children) return [];
      return [...children]
        .map(([name, isDir]): SourceEntry => ({ name, dir: isDir }))
        .sort((a, b) => compareCodeUnits(a.name, b.name));
    },
    async read(path) {
      const oid = files.get(path);
      return oid === undefined ? undefined : read(oid, path);
    },
  };
}
