import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { git } from '../git/exec.ts';

export type RepoDetection = {
  verify: string[];
  prepare?: { run: string[]; when_changed: string[] };
  local_files: string[];
};

type Manager = { lockfile: string; pm: string; install: string; needs?: string };

/** Reihenfolge = Vorrang, falls mehrere Lockfiles nebeneinander liegen. */
const MANAGERS: readonly Manager[] = [
  { lockfile: 'pnpm-lock.yaml', pm: 'pnpm', install: 'pnpm install --frozen-lockfile' },
  { lockfile: 'package-lock.json', pm: 'npm', install: 'npm ci' },
  {
    lockfile: 'yarn.lock',
    pm: 'yarn',
    install: 'yarn install --immutable',
    needs: '.yarnrc.yml',
  },
  { lockfile: 'yarn.lock', pm: 'yarn', install: 'yarn install --frozen-lockfile' },
  { lockfile: 'bun.lock', pm: 'bun', install: 'bun install --frozen-lockfile' },
];

const VERIFY_SCRIPTS = ['lint', 'typecheck', 'test'] as const;

/** Lokale Dateien, die ein Clone mitbringen kann; `.env` gehört bewusst nie dazu. */
const LOCAL_CANDIDATES = ['CLAUDE.local.md', '.claude/settings.local.json', '.mcp.json'] as const;

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function scriptNames(path: string): Promise<Set<string>> {
  let text: string;
  try {
    text = await readFile(join(path, 'package.json'), 'utf8');
  } catch {
    return new Set();
  }
  try {
    const scripts = (JSON.parse(text) as { scripts?: unknown }).scripts;
    if (scripts && typeof scripts === 'object') return new Set(Object.keys(scripts));
  } catch {
    // kaputtes package.json: wie fehlende Skripte behandeln
  }
  return new Set();
}

async function isTracked(path: string, file: string): Promise<boolean> {
  const r = await git(['ls-files', '--error-unmatch', '--', file], { cwd: path, okExitCodes: [1] });
  return r.exitCode === 0;
}

async function findManager(path: string): Promise<Manager | undefined> {
  for (const mgr of MANAGERS) {
    if (!(await exists(join(path, mgr.lockfile)))) continue;
    if (mgr.needs && !(await exists(join(path, mgr.needs)))) continue;
    return mgr;
  }
  return undefined;
}

/**
 * Schlägt `verify`, `prepare` und `local_files` für einen lokalen Clone vor (`backstube.md §2.3.2`).
 * `path` muss ein Git-Repo sein: ob eine vorhandene lokale Datei eingecheckt ist, fragt
 * `git ls-files`, und das scheitert außerhalb eines Repos.
 */
export async function detectRepo(path: string): Promise<RepoDetection> {
  const mgr = await findManager(path);
  const scripts = await scriptNames(path);
  // Ohne Lockfile ist kein Paketmanager erkennbar; `npm run` läuft mit jedem package.json, darum
  // schlägt verify dann npm vor, und prepare bleibt leer, weil es nichts zu installieren gibt.
  const pm = mgr?.pm ?? 'npm';
  const verify = VERIFY_SCRIPTS.filter((s) => scripts.has(s)).map((s) => `${pm} run ${s}`);

  const local_files: string[] = [];
  for (const file of LOCAL_CANDIDATES) {
    if ((await exists(join(path, file))) && !(await isTracked(path, file))) local_files.push(file);
  }

  const result: RepoDetection = { verify, local_files };
  if (mgr) result.prepare = { run: [mgr.install], when_changed: [mgr.lockfile] };
  return result;
}
