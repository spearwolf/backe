/**
 * `backe backlog import <pfad>` (repos.md §2.2, §2.11): holt ein vorhandenes Backlog-Repo samt
 * `.git/backe/` nach `<BACKE_HOME>/backlogs/<name>/clone/` und registriert es. Über Dateisystemgrenzen
 * wird kopiert, die Kopie verglichen und erst dann die Quelle gelöscht.
 */
import { cp, mkdir, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { lockHeld } from '../context/lock.ts';
import { type Env, type Homes, physicalPath } from '../context/paths.ts';
import { assertRegistrable, checkedClonePath, registerBacklog } from '../context/registry.ts';
import { readBacklogName } from '../context/resolve.ts';
import { readUserConfigAllowLegacy } from '../context/user-config.ts';
import { BackeError } from '../core/errors.ts';
import { BacklogConfigSchema } from '../core/schemas.ts';
import { git } from '../git/exec.ts';
import { stateDir } from '../git/local-state.ts';
import { gitDirs, gitToplevel, remoteUrl } from '../git/query.ts';
import { headState } from '../git/repo.ts';
import { exists } from '../store/files.ts';
import { readJsonc } from '../store/jsonc.ts';
import { BACKLOG_CONFIG } from '../store/layout.ts';
import { m } from './backlog-import.messages.ts';

export type CopyDir = (from: string, to: string) => Promise<void>;

const copyTree: CopyDir = (from, to) =>
  cp(from, to, {
    recursive: true,
    verbatimSymlinks: true,
    preserveTimestamps: true,
    errorOnExist: true,
  });

/** HEAD, Sync-Branch und Arbeitsbaum: was die Kopie mit der Quelle teilen muss. */
async function fingerprint(wc: string, branch: string): Promise<string[]> {
  const ref = await git(['rev-parse', '-q', '--verify', `refs/heads/${branch}`], {
    cwd: wc,
    okExitCodes: [1],
  });
  const status = await git(['status', '--porcelain', '--untracked-files=all'], { cwd: wc });
  const { head } = await headState(wc);
  return [head ?? '', ref.stdout.trim(), status.stdout];
}

async function readSync(root: string): Promise<{ remote: string; branch: string }> {
  const file = join(root, BACKLOG_CONFIG);
  const raw = readJsonc(await readFile(file, 'utf8'), file) as { sync?: unknown };
  return BacklogConfigSchema.shape.sync.parse(raw.sync);
}

export async function importBacklog(
  input: { homes: Homes; env: Env; path: string },
  deps: {
    rename?: typeof rename;
    copyDir?: CopyDir;
    rm?: typeof rm;
    register?: typeof registerBacklog;
  } = {},
): Promise<{ name: string; root: string; moved: boolean }> {
  const { homes } = input;
  const source = await physicalPath(input.path);
  const name = await readBacklogName(source);
  if (name === undefined) {
    throw new BackeError('validation', m.notABacklogRepo(source, BACKLOG_CONFIG));
  }
  if ((await gitToplevel(source)) !== source) {
    throw new BackeError('validation', m.notRepoRoot(source));
  }
  const dirs = await gitDirs(source);
  if (dirs.gitDir !== dirs.commonDir) {
    throw new BackeError('validation', m.linkedWorktree(source));
  }
  const target = await checkedClonePath(homes, name);
  const sync = await readSync(source);
  const remote = await remoteUrl(source, sync.remote);
  const entry = { name, ...(remote === undefined ? {} : { remote }) };
  // Vor dem unumkehrbaren Verschieben: dieselben Regeln wie `registerBacklog`, nur lesend.
  assertRegistrable(await readUserConfigAllowLegacy(homes.backeHome), entry);
  const moved = source !== (await physicalPath(target));
  if (moved) {
    if (await exists(target)) {
      throw new BackeError('conflict', m.targetExists(target), {
        hint: m.targetExistsHint(target),
      });
    }
    if (await lockHeld(join(await stateDir(source, { create: false }), 'write.lock'))) {
      throw new BackeError('conflict', m.writeLockHeld(source));
    }
    const { operation } = await headState(source);
    if (operation !== undefined) {
      throw new BackeError('conflict', m.operationRunning(source, operation));
    }
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    try {
      await (deps.rename ?? rename)(source, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
      await relocateByCopy(source, target, sync.branch, deps.copyDir ?? copyTree, deps.rm ?? rm);
    }
  }
  try {
    await (deps.register ?? registerBacklog)(homes, entry, { dropLegacyPaths: true });
  } catch (error) {
    if (!moved) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    throw new BackeError(
      error instanceof BackeError ? error.code : 'unexpected',
      m.registrationFailed(target, reason),
      {
        hint: m.registrationFailedHint(target),
      },
    );
  }
  return { name, root: target, moved };
}

async function relocateByCopy(
  source: string,
  target: string,
  branch: string,
  copyDir: CopyDir,
  remove: typeof rm,
): Promise<void> {
  try {
    await copyDir(source, target);
    // Fehlende Objekte meldete der Vergleich nur als git-Fehler; hier zählt es als Abweichung.
    const fsck = await git(['fsck', '--connectivity-only', '--no-progress'], {
      cwd: target,
      okExitCodes: [1, 2, 128],
    });
    if (fsck.exitCode !== 0) throw new BackeError('conflict', m.copyDiffers(source, target));
    const [a, b] = await Promise.all([fingerprint(source, branch), fingerprint(target, branch)]);
    if (a.some((part, i) => part !== b[i])) {
      throw new BackeError('conflict', m.copyDiffers(source, target));
    }
  } catch (error) {
    await rm(target, { recursive: true, force: true });
    throw error;
  }
  try {
    await remove(source, { recursive: true });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new BackeError('conflict', m.removeSourceFailed(source, target, reason), {
      hint: m.removeSourceFailedHint(source, target),
    });
  }
}
