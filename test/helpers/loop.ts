import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { ResolvedContext } from '../../src/context/resolve.ts';
import { updateUserConfig } from '../../src/context/user-config.ts';
import { normalizeRepoUrl } from '../../src/core/url.ts';
import { git } from '../../src/git/exec.ts';
import type { LoopConfig } from '../../src/loop/config.ts';
import { LoopConfigSchema } from '../../src/loop/config.ts';
import { openStateDb } from '../../src/loop/db/open.ts';
import { insertOrder, type OrderKind } from '../../src/loop/db/tables.ts';
import type { EngineDeps } from '../../src/loop/execute.ts';
import { type LoopPaths, loopPaths } from '../../src/loop/paths.ts';
import { reaperMemory } from '../../src/loop/reaper.ts';
import type { SpawnSpec } from '../../src/loop/runtime/types.ts';
import { loopWorkdirs } from '../../src/loop/workdirs.ts';
import { resolveWorkflows } from '../../src/loop/workflows.ts';
import { createAgent } from '../../src/services/agent.ts';
import { createIssue, type IssueCreateInput } from '../../src/services/issues.ts';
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
        paths,
        workdirs: loopWorkdirs({ paths, homes: b.homes, cfg: used, as }),
        reaper: reaperMemory(),
        workflows: resolveWorkflows(used),
        now: () => new Date(),
        tick: 1,
        sync: { sleep: async () => {}, spawn: () => {} },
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
