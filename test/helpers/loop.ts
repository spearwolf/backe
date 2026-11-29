import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { ResolvedContext } from '../../src/context/resolve.ts';
import type { LoopConfig } from '../../src/loop/config.ts';
import { LoopConfigSchema } from '../../src/loop/config.ts';
import { openStateDb } from '../../src/loop/db/open.ts';
import { insertOrder, type OrderKind } from '../../src/loop/db/tables.ts';
import type { EngineDeps } from '../../src/loop/execute.ts';
import { type LoopPaths, loopPaths } from '../../src/loop/paths.ts';
import type { SpawnSpec } from '../../src/loop/runtime/types.ts';
import { scratchWorkdirs } from '../../src/loop/workdirs.ts';
import { resolveWorkflows } from '../../src/loop/workflows.ts';
import { createAgent } from '../../src/services/agent.ts';
import { createIssue, type IssueCreateInput } from '../../src/services/issues.ts';
import { syncNow } from '../../src/services/sync.ts';
import { ensureWorkingCopy } from '../../src/services/working-copy.ts';
import { type TestBacklog, testBacklog } from './git.ts';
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
      return {
        db,
        cfg,
        runtimes: { acp: runtime },
        as,
        instanceStartedAt: '2026-01-01T00:00:00.000Z',
        activeJobs: new Set(),
        paths,
        workdirs: scratchWorkdirs(paths),
        workflows: resolveWorkflows(cfg),
        now: () => new Date(),
        tick: 1,
        sync: { sleep: async () => {}, spawn: () => {} },
        ...over,
      };
    },
  };
}
