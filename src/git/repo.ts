import { join } from 'node:path';
import { BackeError } from '../core/errors.ts';
import { applyFileChanges, exists, type FileChange, isIssueDirPath } from '../store/files.ts';
import { forChunks, git, PATH_CHUNK } from './exec.ts';
import { knownCommit } from './history.ts';
import { m } from './repo.messages.ts';
import { openRepo } from './store/profile.ts';
import { readHead } from './store/refs.ts';

export type Operation = 'rebase' | 'merge' | 'cherry-pick' | 'revert';

export type HeadState = {
  branch: string | undefined;
  head: string | undefined;
  operation: Operation | undefined;
};

const OPERATION_MARKERS: readonly (readonly [string, Operation])[] = [
  ['rebase-merge', 'rebase'],
  ['rebase-apply', 'rebase'],
  ['MERGE_HEAD', 'merge'],
  ['CHERRY_PICK_HEAD', 'cherry-pick'],
  ['REVERT_HEAD', 'revert'],
];

/**
 * Branch, Commit und laufende Operation von `wc`. Bedient der Store das Repo (backe.md §2.26),
 * liest er HEAD selbst; die Marker liegen dann alle im Git-Dir des Worktrees, denn keiner gehört
 * zu den gemeinsamen Pfaden von `git rev-parse --git-path`. Sonst zwei Git-Aufrufe: `rev-parse`
 * nennt die absoluten Pfade aller Marker in der Reihenfolge von `OPERATION_MARKERS` und danach
 * HEAD, sofern es schon einen Commit gibt (sonst Exit 1, die Pfade stehen trotzdem da).
 */
export async function headState(wc: string): Promise<HeadState> {
  const profile = openRepo(wc);
  if (profile === undefined) return headStateCli(wc);
  const { symref, oid } = readHead(profile);
  if (oid !== undefined) knownCommit(wc, oid);
  let operation: Operation | undefined;
  for (const [marker, op] of OPERATION_MARKERS) {
    if (await exists(join(profile.gitDir, marker))) {
      operation = op;
      break;
    }
  }
  // Nur `refs/heads/` fällt weg; `symbolic-ref --short` machte neben einem Tag `x` `heads/x` daraus.
  return { branch: symref?.replace(/^refs\/heads\//, ''), head: oid, operation };
}

async function headStateCli(wc: string): Promise<HeadState> {
  const markers = OPERATION_MARKERS.flatMap(([marker]) => ['--git-path', marker]);
  const [sym, rev] = await Promise.all([
    git(['symbolic-ref', '-q', '--short', 'HEAD'], { cwd: wc, okExitCodes: [1] }),
    git(['rev-parse', '--path-format=absolute', ...markers, '-q', '--verify', 'HEAD'], {
      cwd: wc,
      okExitCodes: [1],
    }),
  ]);
  const lines = rev.stdout.replace(/\n$/, '').split('\n');
  const paths = lines.slice(0, OPERATION_MARKERS.length);
  const head = rev.exitCode === 0 ? lines[OPERATION_MARKERS.length] : undefined;
  if (head !== undefined) knownCommit(wc, head);
  let operation: Operation | undefined;
  for (const [i, [, op]] of OPERATION_MARKERS.entries()) {
    if (await exists(paths[i] as string)) {
      operation = op;
      break;
    }
  }
  return {
    branch: sym.exitCode === 0 ? sym.stdout.trim() : undefined,
    head,
    operation,
  };
}

/** Liefert den HEAD-Commit, wenn `wc` auf `branch` steht und keine Operation läuft; sonst `conflict`. */
export async function assertOnBranch(wc: string, branch: string): Promise<string> {
  const state = await headState(wc);
  if (state.operation) {
    throw new BackeError('conflict', m.operationRunning(wc, state.operation), {
      hint: `git -C ${wc} ${state.operation} --abort`,
    });
  }
  if (state.branch === undefined) {
    throw new BackeError('conflict', m.detachedHead(wc), {
      hint: `git -C ${wc} switch ${branch}`,
    });
  }
  if (state.branch !== branch) {
    throw new BackeError('conflict', m.wrongBranch(wc, state.branch, branch), {
      hint: `git -C ${wc} switch ${branch}`,
    });
  }
  if (state.head === undefined) {
    throw new BackeError('conflict', m.noCommitYet(wc));
  }
  return state.head;
}

/**
 * Setzt `paths` auf den Stand von HEAD zurück: Pfade, die in HEAD existieren, werden ausgecheckt,
 * alle übrigen aus dem Arbeitsbaum entfernt; danach wird der Index für diese Pfade angeglichen.
 * Lange Listen gehen in Blöcken an git (ARG_MAX).
 */
export async function rollbackPaths(wc: string, paths: readonly string[]): Promise<void> {
  if (paths.length === 0) return;
  const env = { GIT_LITERAL_PATHSPECS: '1' };
  const { head } = await headState(wc);
  const inHead = new Set<string>();
  if (head !== undefined) {
    await forChunks(paths, PATH_CHUNK, async (chunk) => {
      const { stdout } = await git(['ls-tree', '-r', '-z', '--name-only', 'HEAD', '--', ...chunk], {
        cwd: wc,
        env,
      });
      for (const file of stdout.split('\0')) if (file !== '') inHead.add(file);
    });
    await forChunks([...inHead], PATH_CHUNK, async (chunk) => {
      await git(['checkout', '-q', 'HEAD', '--', ...chunk], { cwd: wc, env });
    });
  }
  // Ein Pfad steht in HEAD, wenn er selbst oder ein Vorfahr einer Datei von dort ist.
  const known = new Set(inHead);
  for (const file of inHead) {
    for (let i = file.lastIndexOf('/'); i > 0; i = file.lastIndexOf('/', i - 1)) {
      known.add(file.slice(0, i));
    }
  }
  const removals = paths
    .filter((p) => !known.has(p))
    .map((path): FileChange => {
      return isIssueDirPath(path)
        ? { path, content: null, recursive: true }
        : { path, content: null };
    });
  await applyFileChanges(wc, removals);
  await forChunks(paths, PATH_CHUNK, async (chunk) => {
    await git(['reset', '-q', '--', ...chunk], { cwd: wc, env });
  });
}

/** Pfade unter `paths` mit Änderungen in Index oder Arbeitsbaum gegenüber HEAD, sortiert. */
export async function dirtyPaths(wc: string, paths: readonly string[]): Promise<string[]> {
  // Ein leerer Pathspec würde den ganzen Baum meinen; `forChunks` ruft für [] nichts auf.
  const out = new Set<string>();
  await forChunks(paths, PATH_CHUNK, async (chunk) => {
    const { stdout } = await git(
      ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--', ...chunk],
      { cwd: wc, env: { GIT_LITERAL_PATHSPECS: '1' } },
    );
    for (const entry of stdout.split('\0')) {
      if (entry.length > 3) out.add(entry.slice(3));
    }
  });
  return [...out].sort();
}
