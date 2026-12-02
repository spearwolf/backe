/**
 * Änderungsquellen einer Arbeitskopie für `backe ui` (ui.md §2.4.1) und `backe loop` (die Nachbar-
 * Watch der Schleife, backstube.md §2.9.3): Refs, Arbeitsbaum und
 * Sync-Zustand per `fs.watch`. Git schreibt Refs über Lock-Datei und Umbenennen; beobachtet werden
 * darum Verzeichnisse, nie die Ref-Datei selbst. `WatchFn` ist der Test-Hook: Tests reichen eine
 * Funktion durch, die Ereignisse unterdrückt, um verlorene Ereignisse nachzustellen.
 */
import { watch } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { git } from '../git/exec.ts';
import { openRepo } from '../git/store/profile.ts';
import { isAtomicTemp } from '../store/files.ts';
import { isJunkFile } from '../store/layout.ts';

/** Die Verzeichnisse eines Backlogs, deren Inhalt den sichtbaren Stand bestimmt. */
export const BACKLOG_DIRS = ['issues', 'projects', 'sprints', 'repos', 'users', '.backe'] as const;
const WATCHED_DIRS = BACKLOG_DIRS.map((d) => `${d}/`);

/**
 * Ob ein Pfad im Arbeitsbaum (relativ, mit `/`) den sichtbaren Stand betreffen kann. Sicherungs-
 * und Swap-Dateien von Editoren zählen nicht, sie entstehen bei jedem Hand-Edit; ebenso wenig die
 * Temp-Dateien von `writeFileAtomic` — deren `rename` meldet sich unter dem echten Namen.
 */
export function watchedPath(path: string): boolean {
  if (isJunkFile(path) || isAtomicTemp(path)) return false;
  return WATCHED_DIRS.some((dir) => path.startsWith(dir) || `${path}/` === dir);
}

/** Beobachtet `path`; `filename` ist relativ zu `path` oder `null`, wenn das System keinen nennt. */
export type WatchFn = (
  path: string,
  opts: { recursive: boolean },
  listener: (filename: string | null) => void,
) => { close(): void };

const MISSING = new Set(['ENOENT', 'ENOTDIR']);

/**
 * `fs.watch`, ohne den Prozess am Leben zu halten. Ein fehlendes Verzeichnis ergibt einen Handle,
 * der nichts meldet; ein Fehler des laufenden Watchers (etwa ein gelöschtes Verzeichnis) beendet
 * nur ihn — das Sicherheitsnetz fängt auf, was danach verloren geht.
 */
export const fsWatch: WatchFn = (path, opts, listener) => {
  try {
    const w = watch(path, { recursive: opts.recursive, persistent: false }, (_event, name) =>
      listener(name === null ? null : String(name)),
    );
    w.on('error', () => w.close());
    return { close: () => w.close() };
  } catch (err) {
    if (MISSING.has((err as NodeJS.ErrnoException).code ?? '')) return { close() {} };
    throw err;
  }
};

/**
 * `watch` mit einheitlichen Namen: Ein Ereignis auf dem beobachteten Verzeichnis selbst meldet
 * libuv unter dessen eigenem Namen (FSEvents, wenn es Änderungen zum Verzeichnis zusammenfasst;
 * inotify etwa bei geänderten Rechten), Nodes rekursiver Watch unter Linux mit leerem Namen. Beides
 * sagt nicht, was sich geändert hat, und kommt als `null` an. Ein Eintrag, der so heißt wie sein
 * Verzeichnis, zählt dadurch ebenfalls als unbekannt; das kostet höchstens ein Neuladen.
 */
export function unnamedSelf(watch: WatchFn): WatchFn {
  return (path, opts, listener) => {
    const self = basename(path);
    return watch(path, opts, (name) => listener(name === '' || name === self ? null : name));
  };
}

/** Was eine Arbeitskopie meldet: Ref bewegt, Pfade im Arbeitsbaum (`all` = unbekannt), Sync-Zustand. */
export type WatchSignals = {
  ref(): void;
  paths(paths: string[] | 'all'): void;
  sync(): void;
};

export type Watched = { close(): void };

/** Git-Dir (`HEAD`) und Common-Dir (Refs, `packed-refs`), absolut; bei einem Worktree verschieden. */
export async function gitDirs(root: string): Promise<{ gitDir: string; commonDir: string }> {
  // Bedient der Store das Repo, stehen beide in seinem Profil (backe.md §2.26); physisch wie bei
  // `--path-format=absolute`.
  const profile = openRepo(resolve(root));
  if (profile !== undefined) {
    const [gitDir, commonDir] = await Promise.all([
      realpath(profile.gitDir),
      realpath(profile.commonDir),
    ]);
    return { gitDir, commonDir };
  }
  const { stdout } = await git(
    ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'],
    { cwd: root },
  );
  const [gitDir = '', commonDir = ''] = stdout.split('\n');
  return { gitDir, commonDir };
}

const HEAD_FILES = new Set(['HEAD', 'HEAD.lock']);
/** Dateien im Common-Dir, deren Änderung gepackte Refs bewegt. */
export const PACKED_FILES: ReadonlySet<string> = new Set(['packed-refs', 'packed-refs.lock']);

/** Dateiname aus `fs.watch` mit `/` als Trenner, auch unter Windows. */
export const slashed = (name: string): string => name.replaceAll('\\', '/');

/**
 * Beobachtet `root`: `refs/heads/` (rekursiv) und `packed-refs` unter dem Common-Dir, `HEAD` unter
 * dem Git-Dir, die Backlog-Verzeichnisse (`BACKLOG_DIRS`, je rekursiv, gefiltert per `watchedPath`)
 * und, falls angegeben, `syncDir` (`sync.json`, `conflicts/`). `.git/` und alles andere im
 * Arbeitsbaum bleiben unbeobachtet; ein rekursiver Watch auf die Wurzel legte unter Linux auch
 * auf jedes Verzeichnis unter `.git/objects/` einen inotify-Watch. Die Wurzel selbst wird nur
 * flach beobachtet: Entsteht oder verschwindet ein Backlog-Verzeichnis, wird sein Watch neu
 * geöffnet und das Verzeichnis als geänderter Pfad gemeldet. `close` schließt alle Handles.
 */
export async function watchWorkingCopy(
  root: string,
  opts: { syncDir?: string; watch?: WatchFn },
  on: WatchSignals,
): Promise<Watched> {
  const w = unnamedSelf(opts.watch ?? fsWatch);
  const { gitDir, commonDir } = await gitDirs(root);
  const handles: { close(): void }[] = [];
  const add = (h: { close(): void }) => handles.push(h);
  try {
    add(w(join(commonDir, 'refs', 'heads'), { recursive: true }, () => on.ref()));
    const dirs = gitDir === commonDir ? [gitDir] : [gitDir, commonDir];
    for (const dir of dirs) {
      const names = new Set([
        ...(dir === gitDir ? HEAD_FILES : []),
        ...(dir === commonDir ? PACKED_FILES : []),
      ]);
      add(
        w(dir, { recursive: false }, (name) => {
          if (name === null || names.has(name)) on.ref();
        }),
      );
    }
    const dirHandles = new Map<string, { close(): void }>();
    const openDir = (dir: string) => {
      dirHandles.get(dir)?.close();
      dirHandles.set(
        dir,
        w(join(root, dir), { recursive: true }, (name) => {
          if (name === null) {
            on.paths('all');
            return;
          }
          const path = `${dir}/${slashed(name)}`;
          if (watchedPath(path)) on.paths([path]);
        }),
      );
    };
    add({
      close() {
        for (const h of dirHandles.values()) h.close();
        dirHandles.clear();
      },
    });
    for (const dir of BACKLOG_DIRS) openDir(dir);
    const backlogDirs = new Set<string>(BACKLOG_DIRS);
    add(
      w(root, { recursive: false }, (name) => {
        if (name === null) {
          for (const dir of BACKLOG_DIRS) openDir(dir);
          on.paths('all');
          return;
        }
        if (!backlogDirs.has(name)) return;
        openDir(name);
        on.paths([name]);
      }),
    );
    if (opts.syncDir !== undefined) {
      add(w(opts.syncDir, { recursive: true }, () => on.sync()));
    }
  } catch (err) {
    for (const h of handles) h.close();
    throw err;
  }
  return {
    close() {
      for (const h of handles.splice(0)) h.close();
    },
  };
}
