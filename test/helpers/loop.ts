import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { ResolvedContext } from '../../src/context/resolve.ts';
import { updateUserConfig } from '../../src/context/user-config.ts';
import type { Issue } from '../../src/core/schemas.ts';
import { normalizeRepoUrl } from '../../src/core/url.ts';
import { git } from '../../src/git/exec.ts';
import type { LoopConfig } from '../../src/loop/config.ts';
import { LoopConfigSchema } from '../../src/loop/config.ts';
import { openStateDb } from '../../src/loop/db/open.ts';
import {
  insertMergeJob,
  insertOrder,
  listMergeJobs,
  type MergeJobRow,
  type OrderKind,
} from '../../src/loop/db/tables.ts';
import { backgroundJobs, type EngineDeps } from '../../src/loop/execute.ts';
import { type LoopPaths, loopPaths } from '../../src/loop/paths.ts';
import { reaperMemory } from '../../src/loop/reaper.ts';
import type { SpawnSpec } from '../../src/loop/runtime/types.ts';
import { loopWorkdirs } from '../../src/loop/workdirs.ts';
import { BUILTIN_WORKFLOWS, resolveWorkflows } from '../../src/loop/workflows.ts';
import { createAgent } from '../../src/services/agent.ts';
import { createIssue, type IssueCreateInput } from '../../src/services/issues.ts';
import { openSnapshot } from '../../src/services/read.ts';
import { addRepo } from '../../src/services/repos.ts';
import { syncNow } from '../../src/services/sync.ts';
import { ensureWorkingCopy } from '../../src/services/working-copy.ts';
import { bareRemote, type TestBacklog, testBacklog } from './git.ts';
import { FakeRuntime, type FakeStep } from './loop-runtime.ts';

export type LoopFixture = {
  b: TestBacklog;
  paths: LoopPaths;
  cfg: LoopConfig;
  db: DatabaseSync;
  runtime: FakeRuntime;
  as(role: string): Promise<ResolvedContext>;
  issue(fields: IssueCreateInput): Promise<string>;
  order(kind: OrderKind, ref: string): number;
  /**
   * Abhängigkeiten der Engine über Fixture und Fake-Runtime; Sync-Runden ohne Hintergrundprozess.
   */
  deps(over?: Partial<EngineDeps>): EngineDeps;
};

const ROLES = ['backstube', 'bs-w1', 'bs-w2', 'bs-review'];

/**
 * Backlog mit Remote (ohne `remote: false`), den Rollen der Backstube, geschriebener
 * `config.jsonc`, geöffneter `state.db`, Fake-Runtime und `deps()` für die Engine.
 */
export async function loopFixture(
  opts: {
    slots?: string[];
    limits?: Partial<LoopConfig['limits']>;
    script?: (spec: SpawnSpec) => FakeStep;
    /** Ohne Remote syncen die Arbeitskopien über den lokalen Hub (`backe.md §2.16.1`). */
    remote?: boolean;
    /** Weitere Felder der Host-Config (`repos`, `gates`, `merge` …). */
    config?: Record<string, unknown>;
  } = {},
): Promise<LoopFixture> {
  const b = await testBacklog({ remote: opts.remote ?? true });
  const owner = await b.context();
  for (const handle of ROLES) await createAgent(owner, { handle });
  const paths = loopPaths(b.homes, owner.backlog.value);
  const raw = {
    human: b.handle,
    harness: 'fake',
    harnesses: { fake: { runtime: 'acp', command: ['fake'] } },
    ...(opts.slots === undefined ? {} : { slots: opts.slots }),
    ...(opts.limits === undefined ? {} : { limits: opts.limits }),
    ...opts.config,
  };
  const cfg = LoopConfigSchema.parse(raw);
  await mkdir(dirname(paths.config), { recursive: true });
  await writeFile(paths.config, JSON.stringify(raw, null, 2));
  const { db } = openStateDb(paths.stateDb);

  const contexts = new Map<string, Promise<ResolvedContext>>();
  const as = (role: string): Promise<ResolvedContext> => {
    let ctx = contexts.get(role);
    if (!ctx) {
      ctx = (async () => {
        // Fern vom Backlog auflösen (sonst bindet der cwd jede Rolle an die Arbeitskopie des
        // Owners) und die Arbeitskopie der Rolle anlegen, falls es sie noch nicht gibt.
        // Der Clone prüft, dass die Rolle schon gepusht ist: der Owner pusht ohne
        // Hintergrundprozess.
        await syncNow(owner, { sleep: async () => {}, spawn: () => {} });
        const resolve = () => b.context({ as: role }, b.homes.backeHome);
        await ensureWorkingCopy(await resolve(), role);
        return resolve();
      })();
      contexts.set(role, ctx);
    }
    return ctx;
  };

  const runtime = new FakeRuntime(
    opts.script ?? (() => ({ kind: 'finish', write: async () => {} })),
    as,
  );
  return {
    b,
    paths,
    cfg,
    db,
    runtime,
    as,
    async issue(fields) {
      const { id } = await createIssue(owner, fields);
      return id as string;
    },
    order(kind, ref) {
      return insertOrder(db, { kind, ref }).id;
    },
    deps(over = {}) {
      const used = over.cfg ?? cfg;
      return {
        db,
        cfg: used,
        runtimes: { acp: runtime },
        as,
        instanceStartedAt: '2026-01-01T00:00:00.000Z',
        activeJobs: new Set(),
        jobs: backgroundJobs(),
        paths,
        workdirs: loopWorkdirs({ paths, homes: b.homes, cfg: used, as }),
        reaper: reaperMemory(),
        workflows: resolveWorkflows(used),
        now: () => new Date(),
        tick: 1,
        sync: { sleep: async () => {}, spawn: () => {} },
        notify: async () => {},
        backe: {
          command: ['/usr/bin/node', '/opt/backe/bin/backe.js'],
          backlog: owner.backlog.value,
          env: b.env,
          backeHome: b.homes.backeHome,
        },
        ...over,
      };
    },
  };
}

export type CodeRepoOpts = {
  /** Ohne Angabe `main`; `null` registriert das Repo ohne `default_ref`. */
  defaultRef?: string | null;
  /** Mit Bare-Remote `origin` (Default); ohne steht im Backlog eine URL, die kein Remote trägt. */
  remote?: boolean;
  /** Lokaler Pfad in der User-Config (Default). */
  local?: boolean;
  /** Weitere Dateien im ersten Commit, Pfad → Inhalt. */
  files?: Record<string, string>;
};

const COMMITTER = {
  GIT_AUTHOR_NAME: 'T',
  GIT_AUTHOR_EMAIL: 't@example.invalid',
  GIT_COMMITTER_NAME: 'T',
  GIT_COMMITTER_EMAIL: 't@example.invalid',
};

/**
 * Code-Repo `name` unter `<home>/code/<name>` mit einem Commit (`README` plus `files`), als Owner
 * im Backlog registriert und, sofern `local`, mit lokalem Pfad in der User-Config. Vor dem ersten
 * `f.as(…)` aufrufen: Die Rollenkontexte lesen die User-Config einmal.
 */
export async function addCodeRepo(
  f: LoopFixture,
  name: string,
  opts: CodeRepoOpts = {},
): Promise<{ clone: string; remote?: string }> {
  const g = (cwd: string, ...args: string[]) => git(args, { cwd, env: COMMITTER });
  const clone = join(f.b.homes.home, 'code', name);
  await mkdir(clone, { recursive: true });
  await g(clone, 'init', '-q', '-b', 'main');
  for (const [file, content] of Object.entries({ README: 'r\n', ...opts.files })) {
    await mkdir(dirname(join(clone, file)), { recursive: true });
    await writeFile(join(clone, file), content);
  }
  await g(clone, 'add', '-A');
  await g(clone, 'commit', '-q', '-m', 'init');
  let url = `https://example.invalid/acme/${name}`;
  let remote: string | undefined;
  if (opts.remote !== false) {
    remote = await bareRemote();
    await g(clone, 'remote', 'add', 'origin', remote);
    await g(clone, 'push', '-q', 'origin', 'main');
    url = remote;
  }
  const defaultRef = opts.defaultRef === undefined ? 'main' : opts.defaultRef;
  await addRepo(await f.b.context(), {
    url,
    name,
    ...(defaultRef === null ? {} : { defaultRef }),
  });
  if (opts.local !== false) {
    await updateUserConfig(f.b.homes.backeHome, () => [
      { path: ['repos', normalizeRepoUrl(url)], value: clone },
    ]);
  }
  return { clone, ...(remote === undefined ? {} : { remote }) };
}

export type MergeFixture = LoopFixture & {
  /** Clone des Repos `webapp` (der Mensch hat dort `main` ausgecheckt). */
  clone: string;
  /** Bare-Remote `origin`; fehlt mit `remote: false`. */
  remote?: string;
  /**
   * Das Arbeits-Issue: ohne andere Angabe State `review`, Phase `merge`; Branch `backstube/<id>`
   * mit einem Commit.
   */
  id: string;
  /** Worktree des Issues. */
  worktree: string;
  /** ID des Merge-Jobs des Issues. */
  jobId: number;
  /** Die Zeile des Jobs, frisch aus der Datenbank. */
  job(): MergeJobRow;
  /** Abhängigkeiten von `runMergeJob`: Engine-Deps mit einem nicht abgebrochenen Signal. */
  jobDeps(over?: Record<string, unknown>): EngineDeps & { signal: AbortSignal };
  /** Git mit fester Test-Identität; liefert stdout ohne Zeilenende. */
  git(cwd: string, ...args: string[]): Promise<string>;
  /** Ein Commit auf `main` im Clone des Menschen, gepusht (ohne Remote nur lokal); liefert den Commit. */
  humanCommit(file: string, content?: string): Promise<string>;
  /** Owner und `backstube` holen den Stand des jeweils anderen. */
  refresh(): Promise<void>;
  /** Ein Issue aus der Arbeitskopie von `backstube`. */
  read(id: string): Promise<Issue>;
};

/**
 * Merge-Queue gegen echte Git-Repos (`backstube.md §5`): Backlog mit lokalem Hub, Repo `webapp` mit
 * Bare-Remote (wie `bareRemoteRepo()`, über `addCodeRepo`), Host-Config mit `repos.webapp` (Default
 * `verify: ['true']`), ein Issue in Phase `merge`, dessen Worktree `workdirs.prepare` anlegt, mit
 * einem Commit aus `files` auf `backstube/<id>`, und ein Merge-Job auf `pending`.
 */
export async function mergeFixture(
  opts: {
    repo?: Record<string, unknown>;
    config?: Record<string, unknown>;
    limits?: Partial<LoopConfig['limits']>;
    remote?: boolean;
    /** Dateien des Commits auf dem Issue-Branch; `{}` lässt den Branch ohne Commit. */
    files?: Record<string, string>;
    /** Assignee des Issues, etwa ein Slot, damit der Snapshot der Engine es sieht. */
    assignee?: string;
    /** Weitere Properties des Issues (`key=value`). */
    props?: string[];
    /** State und `backstube.phase` des Issues; ohne Angabe `review` und `merge`. */
    state?: 'review' | 'in_progress';
    phase?: string;
    /** Was die Sessions der Fake-Runtime tun; ohne Angabe enden sie sofort ohne Write. */
    script?: (spec: SpawnSpec) => FakeStep;
  } = {},
): Promise<MergeFixture> {
  const f = await loopFixture({
    slots: ['bs-w1'],
    remote: false,
    ...(opts.script === undefined ? {} : { script: opts.script }),
    ...(opts.limits === undefined ? {} : { limits: opts.limits }),
    config: { repos: { webapp: { verify: ['true'], ...opts.repo } }, ...opts.config },
  });
  const { clone, remote } = await addCodeRepo(f, 'webapp', { remote: opts.remote ?? true });
  const g = async (cwd: string, ...args: string[]) =>
    (await git(args, { cwd, env: COMMITTER })).stdout.trim();
  const owner = await f.b.context();
  const sync = { sleep: async () => {}, spawn: () => {} };
  const refresh = async () => {
    const backstube = await f.as('backstube');
    await syncNow(backstube, sync);
    await syncNow(owner, sync);
    await syncNow(backstube, sync);
  };
  const read = async (id: string) => {
    const { snapshot } = await openSnapshot(await f.as('backstube'));
    return snapshot.issues.get(id)?.data as Issue;
  };
  const id = await f.issue({
    title: 'Add feature',
    state: opts.state ?? 'review',
    repos: ['webapp'],
    props: [`backstube.phase=${opts.phase ?? 'merge'}`, ...(opts.props ?? [])],
    ...(opts.assignee === undefined ? {} : { assignee: opts.assignee }),
  });
  await refresh();
  const prepared = await f
    .deps()
    .workdirs.prepare({ issue: await read(id), workflow: BUILTIN_WORKFLOWS.direct });
  if (!('cwd' in prepared)) throw new Error(`worktree not prepared: ${JSON.stringify(prepared)}`);
  const worktree = prepared.cwd;
  const files = opts.files ?? { 'feature.txt': 'feature\n' };
  if (Object.keys(files).length > 0) {
    for (const [file, content] of Object.entries(files)) {
      await mkdir(dirname(join(worktree, file)), { recursive: true });
      await writeFile(join(worktree, file), content);
    }
    await g(worktree, 'add', '-A');
    await g(worktree, 'commit', '-q', '-m', 'feature');
  }
  await refresh();
  const jobId = insertMergeJob(f.db, {
    issue_id: id,
    repo: 'webapp',
    target: 'default',
    branch: `backstube/${id}`,
  }).id;
  return {
    ...f,
    clone,
    ...(remote === undefined ? {} : { remote }),
    id,
    worktree,
    jobId,
    job: () => listMergeJobs(f.db).find((j) => j.id === jobId) as MergeJobRow,
    jobDeps: (over = {}) => ({ ...f.deps(), signal: new AbortController().signal, ...over }),
    git: g,
    async humanCommit(file, content = `${file}\n`) {
      await mkdir(dirname(join(clone, file)), { recursive: true });
      await writeFile(join(clone, file), content);
      await g(clone, 'add', '-A');
      await g(clone, 'commit', '-q', '-m', `human ${file}`);
      if (remote !== undefined) await g(clone, 'push', '-q', 'origin', 'main');
      return g(clone, 'rev-parse', 'HEAD');
    },
    refresh,
    read,
  };
}
