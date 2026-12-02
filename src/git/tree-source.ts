import { compareCodeUnits } from '../core/compare.ts';
import { parseIssuePath } from '../store/layout.ts';
import type { SourceEntry, TreeSource } from '../store/source.ts';
import { git } from './exec.ts';
import { listFiles, readBlobs } from './history.ts';

/** Was `loadSnapshotFrom` fast immer liest; kommt in einem einzigen `cat-file --batch` vorab. */
const PRELOAD_DIRS = ['.backe/', 'users/', 'projects/', 'sprints/', 'repos/'];
/** Wie `readBlobs`: Replace-Refs schieben keine anderen Objekte unter. */
const ENV = { GIT_NO_REPLACE_OBJECTS: '1' } as const;
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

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

  const dirs = new Map<string, Map<string, boolean>>([['', new Map()]]);
  // Blob-ID je Pfad: Gelesen wird über die ID, nicht über `<baum>:<pfad>`, das jeden Pfad erneut
  // durch die Bäume auflösen müsste.
  const files = new Map<string, string>();
  for (const { mode, type, oid, name: path } of await listFiles(wc, tree)) {
    // Symlinks und Submodule sieht auch ein Dateisystem-Lauf nicht als Dateien.
    if (type !== 'blob' || mode === '120000') continue;
    files.set(path, oid);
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

  const cache = new Map<string, Buffer | null>();
  const preload = [...files].filter(([path]) => wanted(path)).map(([, oid]) => oid);
  for (const [oid, content] of await readBlobs(wc, preload)) cache.set(oid, content);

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
      if (oid === undefined) return undefined;
      if (!cache.has(oid)) {
        for (const [o, content] of await readBlobs(wc, [oid])) cache.set(o, content);
      }
      return cache.get(oid) ?? undefined;
    },
  };
}
