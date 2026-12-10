import { existsSync } from 'node:fs';
import { chmod, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { tempDir } from '../../test/helpers/backlog.ts';
import { catchErrAsync } from '../../test/helpers/catch.ts';
import { gitInit } from '../../test/helpers/context.ts';
import { lastCommitOps, revParse } from '../../test/helpers/git.ts';
import { addCodeRepo, type LoopFixture, loopFixture } from '../../test/helpers/loop.ts';
import type { FakeStep } from '../../test/helpers/loop-runtime.ts';
import { fakeWatcher } from '../../test/helpers/watch.ts';
import { physicalPath } from '../context/paths.ts';
import type { ResolvedContext } from '../context/resolve.ts';
import { updateUserConfig } from '../context/user-config.ts';
import { git } from '../git/exec.ts';
import { setLocale } from '../i18n/locale.ts';
import type { Notice } from '../ops/notice.ts';
import { editIssue, moveIssue } from '../services/issues.ts';
import { openSnapshot } from '../services/read.ts';
import { locateRepo } from '../services/repo-local.ts';
import { repoAddFields } from '../services/repo-register.ts';
import { addRepo } from '../services/repos.ts';
import { createSprint } from '../services/sprints.ts';
import { syncNow } from '../services/sync.ts';
import { executeWrite } from '../services/write.ts';
import { BACKLOG_CONFIG } from '../store/layout.ts';
import { readLoopConfig } from './config.ts';
import { updateLoopConfig } from './config-write.ts';
import { openStateDb } from './db/open.ts';
import {
  insertMergeJob,
  insertOrder,
  insertRun,
  kvGet,
  listOrders,
  listRuns,
  listShifts,
  openShift,
  RECONSTRUCT_KEY,
} from './db/tables.ts';
import { type Engine, startEngine, type TickResult } from './engine.ts';
import { acquireInstance, instanceStatus } from './instance.ts';
import { readJournal } from './journal.ts';
import type { OrderReport } from './order-end.ts';
import { withdrawOrder } from './orders.ts';
import { setPaused } from './pause.ts';
import type { Preview } from './preview.ts';
import { AcpRuntime } from './runtime/acp.ts';
import type { SpawnSpec } from './runtime/types.ts';
import { engineRuntimes } from './runtimes.ts';
import type { SetupStep } from './setup.ts';
import { recordShift } from './shift.ts';
import { runService, type StartInput, type StartUi, startOrder, stopOrder } from './start.ts';

const noSpawn = { sleep: async () => {}, spawn: () => {} };
/** Die Instanz-Prüfung ohne Boot-Grenze, wie in `engine.test.ts`. */
const lock = { bootTime: 0 };
const TASK = 'backstube.workflow=task';
const SPRINT = { kind: 'sprint', ref: 'w47' } as const;

let f: LoopFixture;
let owner: ResolvedContext;
let engines: Engine[];
/** Was die nächste Fake-Session tut; ohne Vorgabe lebt sie bis `kill`. */
let script: (spec: SpawnSpec) => FakeStep;

beforeEach(async () => {
  script = () => ({ kind: 'hang' });
  f = await loopFixture({ slots: ['bs-w1'], script: (spec) => script(spec) });
  owner = await f.b.context();
  engines = [];
  await createSprint(owner, { slug: 'w47' });
  // Die Engine legt die Arbeitskopien der Rollen an; dafür müssen sie gepusht sein.
  await syncNow(owner, noSpawn);
});

afterEach(async () => {
  vi.useRealTimers();
  for (const e of engines) await e.stop();
  await f.runtime.settle();
  expect(f.runtime.errors).toEqual([]);
});

/** Ein Issue im Sprint `w47`, danach gepusht, damit `backstube` und die Slots es sehen. */
async function issue(props: string[] = [TASK], repos?: string[]): Promise<string> {
  const id = await f.issue({
    title: 'work',
    state: 'todo',
    sprints: ['w47'],
    props,
    ...(repos === undefined ? {} : { repos }),
  });
  await syncNow(owner, noSpawn);
  return id;
}

type Ui = StartUi & {
  log: string[];
  previews: Preview[];
  steps: SetupStep[];
  ticks: TickResult[];
  reports: OrderReport[];
  notices: { notices: Notice[]; warnings: string[] }[];
  /** Erfüllt sich, sobald Tick `n` gemeldet ist. */
  ticked(n: number): Promise<void>;
};

function fakeUi(over: Partial<StartUi> & { onTick?: (r: TickResult) => void } = {}): Ui {
  const waiting = new Map<number, () => void>();
  const ui: Ui = {
    log: [],
    previews: [],
    steps: [],
    ticks: [],
    reports: [],
    notices: [],
    tty: true,
    verify: vi.fn(async () => []),
    harnessCommand: vi.fn(async () => ['fake']),
    confirm: vi.fn(async () => true),
    showPreview(p) {
      ui.log.push('preview');
      ui.previews.push(p);
    },
    showSetup(s) {
      ui.log.push(`setup:${s.step}`);
      ui.steps.push(s);
    },
    showTick(r) {
      ui.log.push(`tick:${r.tick}`);
      ui.ticks.push(r);
      over.onTick?.(r);
      waiting.get(r.tick)?.();
    },
    showReport(r) {
      ui.log.push('report');
      ui.reports.push(r);
    },
    showNotices(notices, warnings) {
      ui.log.push('notices');
      ui.notices.push({ notices, warnings });
    },
    ticked(n) {
      if (ui.ticks.some((t) => t.tick === n)) return Promise.resolve();
      return new Promise((resolve) => waiting.set(n, resolve));
    },
    ...over,
  };
  return ui;
}

async function input(over: Partial<StartInput> = {}): Promise<StartInput> {
  return {
    homes: f.b.homes,
    env: f.b.env,
    backlog: 'acme',
    runtimes: { acp: f.runtime },
    lock,
    sync: noSpawn,
    watch: fakeWatcher().watch,
    // Außerhalb jedes Clones aufgelöst: kein Repo im Kontext.
    ctx: owner,
    args: { ref: 'w47' },
    dryRun: false,
    ui: fakeUi(),
    signal: new AbortController().signal,
    ...over,
  };
}

/** Eine laufende Instanz mit lebender PID (dieser Prozess), wie `backe loop run` sie einträgt. */
function runningInstance(): { host: string; pid: number } {
  const me = { host: hostname(), pid: process.pid };
  acquireInstance(f.db, { ...me, started_at: new Date().toISOString() }, lock);
  return me;
}

const orders = () => listOrders(f.db).map((o) => [o.kind, o.ref, o.state]);

describe('startOrder: setup', () => {
  test('without config and with a terminal the setup runs before the preview', async () => {
    await rm(f.paths.config);
    await issue();
    const handedTo = runningInstance();
    const ui = fakeUi();

    const outcome = await startOrder(await input({ ui }));

    const firstPreview = ui.log.indexOf('preview');
    expect(ui.log.slice(0, firstPreview)).toContain('setup:config');
    expect(ui.log.slice(firstPreview)).toEqual(['preview']);
    expect(outcome.setup).toEqual(ui.steps);
    expect((await readLoopConfig(f.paths.config))?.human).toBe(f.b.handle);
    expect(outcome.handedTo).toEqual(handedTo);
    expect(orders()).toEqual([['sprint', 'w47', 'active']]);
  });

  test('without config the foreground engine builds its runtimes from the config the setup wrote', async () => {
    await rm(f.paths.config);
    let engine: Engine | undefined;
    // Ein Auftrag ohne Issues ist im ersten Tick fertig: Der Vordergrund endet ohne Timer.
    const ui = fakeUi();
    const cli = engineRuntimes({ homes: f.b.homes, env: f.b.env, backlog: 'acme' });

    await startOrder(
      await input({
        ui,
        runtimes: cli.runtimes,
        onEngine: (e) => {
          engine = e;
          cli.onEngine?.(e);
        },
      }),
    );

    expect(ui.log.indexOf('setup:config')).toBeGreaterThanOrEqual(0);
    const written = await readLoopConfig(f.paths.config);
    expect(engine?.deps.cfg).toEqual(written);
    expect(engine?.deps.runtimes.acp).toBeInstanceOf(AcpRuntime);
    expect(ui.ticks.map((t) => t.tick)).toEqual([1]);
  });

  test('without config and without a terminal it is usage with a hint on backe loop init; nothing is written', async () => {
    setLocale('en');
    try {
      await rm(f.paths.config);
      await issue();
      const ui = fakeUi({ tty: false });

      const err = await catchErrAsync(async () => startOrder(await input({ ui })));

      expect(err.code).toBe('usage');
      expect(err.hint).toContain('backe loop init');
      expect(existsSync(f.paths.config)).toBe(false);
      expect(orders()).toEqual([]);
      expect(ui.log).toEqual([]);
    } finally {
      setLocale('de');
    }
  });

  test('a repo the config does not know yet is set up; the preview finds its local path', async () => {
    const dir = join(f.b.homes.home, 'code', 'webapp');
    await addRepo(owner, { url: 'https://github.com/acme/webapp', name: 'webapp' });
    await gitInit(dir);
    await updateUserConfig(f.b.homes.backeHome, () => [
      { path: ['backlogs', f.b.name, 'repos', 'webapp'], value: dir },
    ]);
    owner = await f.b.context();
    await issue([TASK], ['webapp']);
    runningInstance();
    const ui = fakeUi();

    const outcome = await startOrder(await input({ ui }));

    // Die Fixture deklariert die Properties nicht: Mit Config holt die Einrichtung sie nach.
    expect(ui.steps.map((s) => [s.step, s.status])).toEqual([
      ['repos', 'warn'],
      ['props', 'done'],
      ['config', 'done'],
    ]);
    expect(ui.verify).toHaveBeenCalledWith('webapp', { verify: [], local_files: [] });
    expect((await readLoopConfig(f.paths.config))?.repos.webapp).toBeDefined();
    // Kein `repo_not_local` mehr: Der Modus `repo` hat jetzt ein Arbeitsverzeichnis.
    expect(outcome.preview.items.map((i) => [i.repo, i.obstacle])).toEqual([['webapp', undefined]]);
  });

  test('a signal aborted during the setup places no order', async () => {
    await rm(f.paths.config);
    await issue();
    runningInstance();
    const ac = new AbortController();
    // Ctrl-C außerhalb einer Frage: Die Einrichtung läuft zu Ende, der Auftrag entsteht nicht.
    const ui = fakeUi({
      harnessCommand: vi.fn(async () => {
        ac.abort();
        return ['fake'];
      }),
    });

    await expect(startOrder(await input({ ui, signal: ac.signal }))).rejects.toMatchObject({
      name: 'AbortError',
    });

    expect(ui.log).not.toContain('preview');
    expect(orders()).toEqual([]);
  });

  test('a known config without new repos runs no setup', async () => {
    await issue();
    runningInstance();
    const ui = fakeUi();

    const outcome = await startOrder(await input({ ui }));

    expect(ui.steps).toEqual([]);
    expect(outcome.setup).toBeUndefined();
  });

  test('a known config with a role that has no identity here sets it up before the preview', async () => {
    await updateLoopConfig(f.paths.config, [{ path: ['triage'], value: 'bs-judge' }]);
    await issue();
    runningInstance();
    const ui = fakeUi();

    await startOrder(await input({ ui }));

    expect(ui.steps.map((s) => [s.step, s.status])).toContainEqual(['identities', 'done']);
    expect(ui.log.indexOf('setup:identities')).toBeLessThan(ui.log.indexOf('preview'));
    expect(ui.confirm).not.toHaveBeenCalled();
  });

  test('without a terminal a role without identity is usage with a hint on backe loop init; no order', async () => {
    setLocale('en');
    try {
      await updateLoopConfig(f.paths.config, [{ path: ['triage'], value: 'bs-judge' }]);
      await issue();
      const ui = fakeUi({ tty: false });

      const err = await catchErrAsync(async () => startOrder(await input({ ui })));

      expect(err.code).toBe('usage');
      expect(err.message).toContain('bs-judge');
      expect(err.hint).toContain('backe loop init');
      expect(orders()).toEqual([]);
    } finally {
      setLocale('de');
    }
  });

  test('without a terminal a repo the config does not know is left to the preview', async () => {
    await addRepo(owner, { url: 'https://github.com/acme/webapp', name: 'webapp' });
    await issue([TASK], ['webapp']);
    runningInstance();
    const ui = fakeUi({ tty: false });

    const outcome = await startOrder(await input({ ui }));

    expect(ui.steps).toEqual([]);
    expect(outcome.setup).toBeUndefined();
    expect(outcome.preview.items[0]?.obstacle).toEqual({
      code: 'repo_not_local',
      detail: { repo: 'webapp', url: 'https://github.com/acme/webapp' },
    });
    expect(outcome.created).toBe(true);
  });
  // Als root greift der Modus 000 nicht; dann gibt es nichts zu prüfen.
  test.skipIf(process.getuid?.() === 0)(
    'a repo whose local path cannot be searched is left to the preview as not local',
    async () => {
      const locked = join(f.b.homes.home, 'locked');
      const dir = join(locked, 'webapp');
      await gitInit(dir);
      await addRepo(owner, { url: 'https://github.com/acme/webapp', name: 'webapp' });
      await updateUserConfig(f.b.homes.backeHome, () => [
        { path: ['backlogs', f.b.name, 'repos', 'webapp'], value: dir },
      ]);
      owner = await f.b.context();
      await issue([TASK], ['webapp']);
      runningInstance();
      // Ohne Suchrecht im Elternverzeichnis scheitert schon `stat` auf den Pfad (`EACCES`).
      await chmod(locked, 0o000);
      try {
        const outcome = await startOrder(await input({ ui: fakeUi({ tty: false }) }));

        expect(outcome.preview.items[0]?.obstacle).toEqual({
          code: 'repo_not_local',
          detail: { repo: 'webapp', url: 'https://github.com/acme/webapp' },
        });
        expect(outcome.created).toBe(true);
      } finally {
        await chmod(locked, 0o755);
      }
    },
  );

  test.skipIf(process.getuid?.() === 0)(
    'with a terminal a new repo whose local path cannot be searched is a warning of the setup and not local',
    async () => {
      const locked = join(f.b.homes.home, 'locked');
      const dir = join(locked, 'webapp');
      await gitInit(dir);
      await addRepo(owner, { url: 'https://github.com/acme/webapp', name: 'webapp' });
      await updateUserConfig(f.b.homes.backeHome, () => [
        { path: ['backlogs', f.b.name, 'repos', 'webapp'], value: dir },
      ]);
      owner = await f.b.context();
      await issue([TASK], ['webapp']);
      runningInstance();
      const ui = fakeUi();
      await chmod(locked, 0o000);
      try {
        const outcome = await startOrder(await input({ ui }));

        expect(ui.steps.find((st) => st.step === 'repos')).toMatchObject({
          status: 'warn',
          detail: expect.stringContaining('EACCES'),
        });
        expect(ui.verify).not.toHaveBeenCalled();
        expect(outcome.preview.items[0]?.obstacle).toEqual({
          code: 'repo_not_local',
          detail: { repo: 'webapp', url: 'https://github.com/acme/webapp' },
        });
        expect(outcome.created).toBe(true);
      } finally {
        await chmod(locked, 0o755);
      }
    },
  );

  test('an unknown --workflow without config and with a terminal sets nothing up', async () => {
    await rm(f.paths.config);
    await issue();
    const ui = fakeUi();

    const err = await catchErrAsync(async () =>
      startOrder(await input({ ui, args: { ref: 'w47', workflow: 'nope' } })),
    );

    expect(err.code).toBe('usage');
    expect(ui.log).toEqual([]);
    expect(existsSync(f.paths.config)).toBe(false);
    expect(orders()).toEqual([]);
  });

  test('--target sprint is usage before anything is set up or written', async () => {
    await rm(f.paths.config);
    await issue();
    const ui = fakeUi();

    const err = await catchErrAsync(async () =>
      startOrder(await input({ ui, args: { ref: 'w47', target: 'sprint' } })),
    );

    expect(err.code).toBe('usage');
    expect(ui.log).toEqual([]);
    expect(existsSync(f.paths.config)).toBe(false);
    expect(orders()).toEqual([]);
  });
});

describe('startOrder: the repo of the context (backstube.md §2.3.1)', () => {
  const DIRECT = 'backstube.workflow=direct';
  const URL = 'https://github.com/acme/webapp';

  /** Ein Clone unter `<home>/code/webapp` mit Remote `origin`, von dem das Backlog nichts weiß. */
  async function unknownClone(): Promise<string> {
    const dir = join(f.b.homes.home, 'code', 'webapp');
    await mkdir(dir, { recursive: true });
    await git(['init', '-q', '-b', 'main'], { cwd: dir });
    await git(['remote', 'add', 'origin', URL], { cwd: dir });
    return dir;
  }

  /** `start` im Verzeichnis `cwd`, mit dem Kontext, den die CLI dort auflöst. */
  async function inDir(cwd: string, over: Partial<StartInput> = {}): Promise<StartInput> {
    return input({ ctx: await f.b.context({ backlog: 'acme' }, cwd), ...over });
  }

  const reposOf = async (id: string) =>
    (await openSnapshot(await f.b.context())).snapshot.issues.get(id)?.data.repos;
  const bindings = async () => (await f.b.context()).userConfig.backlogs?.[f.b.name]?.repos;

  const lastOps = async () => (await lastCommitOps(f.b.root)).ops;

  /** Die git-Prozesse, die `fn` mit `cwd` gleich `root` startet (`BACKE_TRACE_SPAWN`). */
  async function spawnsIn(root: string, fn: () => Promise<unknown>): Promise<number> {
    const file = join(await tempDir(), 'spawns');
    process.env.BACKE_TRACE_SPAWN = file;
    try {
      await fn();
    } finally {
      delete process.env.BACKE_TRACE_SPAWN;
    }
    const lines = existsSync(file) ? (await readFile(file, 'utf8')).split('\n') : [];
    return lines.filter((l) => l.split('\t')[2] === root).length;
  }

  test('an issue without a repo whose workflow requires one is linked to it, also without a terminal', async () => {
    const { clone } = await addCodeRepo(f, 'webapp');
    await addRepo(owner, { url: 'https://github.com/acme/api', name: 'api' });
    const bare = await issue([DIRECT]);
    const own = await issue([DIRECT], ['api']);
    const optional = await issue([TASK]);
    runningInstance();

    const outcome = await startOrder(await inDir(clone, { ui: fakeUi({ tty: false }) }));

    expect(outcome.preview.items.map((i) => [i.id, i.repo, i.repo_source]).sort()).toEqual(
      [
        [bare, 'webapp', 'context'],
        [own, 'api', undefined],
        [optional, undefined, undefined],
      ].sort(),
    );
    expect(await reposOf(bare)).toEqual(['webapp']);
    expect(await reposOf(own)).toEqual(['api']);
    expect(await reposOf(optional)).toBeUndefined();
    expect(outcome.created).toBe(true);
  });

  test('a dry run previews the link and writes nothing', async () => {
    const { clone } = await addCodeRepo(f, 'webapp');
    const id = await issue([DIRECT]);

    const outcome = await startOrder(await inDir(clone, { dryRun: true }));

    expect(outcome.preview.items.map((i) => [i.repo, i.repo_source])).toEqual([
      ['webapp', 'context'],
    ]);
    expect(await reposOf(id)).toBeUndefined();
  });

  test('a second start links an issue that joined the running order without a repo', async () => {
    const { clone } = await addCodeRepo(f, 'webapp');
    await issue([DIRECT]);
    runningInstance();
    await startOrder(await inDir(clone, { ui: fakeUi({ tty: false }) }));
    const late = await issue([DIRECT]);

    const outcome = await startOrder(await inDir(clone, { ui: fakeUi({ tty: false }) }));

    expect(outcome.created).toBe(false);
    expect(await reposOf(late)).toEqual(['webapp']);
  });

  test('outside a clone the issue keeps its obstacle and stays unlinked', async () => {
    const id = await issue([DIRECT]);
    runningInstance();

    const outcome = await startOrder(await input({ ui: fakeUi({ tty: false }) }));

    expect(outcome.preview.items[0]?.obstacle?.code).toBe('repo_missing');
    expect(await reposOf(id)).toBeUndefined();
  });

  describe('in a clone the backlog does not know (repos.md §2.9)', () => {
    /** Ein Clone ohne Remote unter `<home>/code/webapp`: ein Kandidat mit dem Nick `webapp`. */
    async function candidateClone(): Promise<string> {
      const dir = join(f.b.homes.home, 'code', 'webapp');
      await mkdir(dir, { recursive: true });
      await git(['init', '-q', '-b', 'main'], { cwd: dir });
      return dir;
    }

    test.each<[string, boolean, { url?: string }]>([
      ['without a remote and without a terminal', false, {}],
      ['without a remote and with a terminal', true, {}],
      ['with a remote and without a terminal', false, { url: URL }],
    ])(
      '%s start registers it in the batch of the link, binds it and places the order',
      async (_n, tty, fields) => {
        const clone = fields.url === undefined ? await candidateClone() : await unknownClone();
        const id = await issue([DIRECT]);
        runningInstance();

        const ui = fakeUi({ tty });

        const outcome = await startOrder(await inDir(clone, { ui }));

        expect(await lastOps()).toEqual([
          { op: 'repo.add', name: 'webapp', ...fields, default_ref: 'main' },
          { op: 'issue.link', id, repo: 'webapp' },
        ]);
        const path = await physicalPath(clone);
        expect(await bindings()).toEqual({ webapp: path });
        const notices = [
          expect.objectContaining({ code: 'repo_registered', repo: 'webapp', path }),
        ];
        expect(outcome.notices).toEqual(notices);
        // Gemeldet gleich nach dem Commit, nicht erst am Ende des Auftrags.
        expect(ui.notices).toEqual([{ notices, warnings: [] }]);
        expect(ui.log.slice(ui.log.indexOf('preview'))).toEqual(['preview', 'notices']);
        expect(outcome.preview.items.map((i) => [i.repo, i.repo_source])).toEqual([
          ['webapp', 'context'],
        ]);
        expect(await reposOf(id)).toEqual(['webapp']);
        expect(outcome.created).toBe(true);
      },
    );

    test('with a terminal the setup detects its values at the root before the preview', async () => {
      const clone = await candidateClone();
      await issue([DIRECT]);
      runningInstance();
      const ui = fakeUi({ verify: vi.fn(async () => ['make test']) });

      const outcome = await startOrder(await inDir(clone, { ui }));

      expect((await readLoopConfig(f.paths.config))?.repos.webapp?.verify).toEqual(['make test']);
      expect(ui.log.indexOf('setup:repos')).toBeLessThan(ui.log.indexOf('preview'));
      expect(outcome.preview.items.map((i) => [i.repo, i.repo_source, i.obstacle])).toEqual([
        ['webapp', 'context', undefined],
      ]);
    });

    test('a dry run writes and binds nothing and previews it with its root as local path', async () => {
      const clone = await unknownClone();
      const id = await issue([DIRECT]);
      const head = await revParse(f.b.root, 'HEAD');
      const ui = fakeUi();

      const outcome = await startOrder(await inDir(clone, { ui, dryRun: true }));

      expect(ui.log).toEqual(['preview']);
      // Mit lokalem Pfad gerechnet, sonst stünde dort `repo_not_local`; `verify` erkennt erst die Einrichtung.
      expect(outcome.preview.items.map((i) => [i.repo, i.repo_source, i.obstacle])).toEqual([
        ['webapp', 'context', { code: 'verify_missing', detail: { repo: 'webapp' } }],
      ]);
      expect(await revParse(f.b.root, 'HEAD')).toBe(head);
      expect(await bindings()).toBeUndefined();
      expect(await reposOf(id)).toBeUndefined();
    });

    test('the notice reaches the UI even when start fails after the commit', async () => {
      const clone = await candidateClone();
      await issue([DIRECT]);
      // Wie »a rival still starting«: Erst `startEngine` sieht die andere Instanz lebend.
      const other = { host: hostname(), pid: 4242 };
      acquireInstance(f.db, { ...other, started_at: new Date().toISOString() }, lock);
      let checks = 0;
      const starting = {
        bootTime: 0,
        isAlive: (pid: number) => pid === other.pid && ++checks === 2,
      };
      const ui = fakeUi({ tty: false });

      const err = await catchErrAsync(async () =>
        startOrder(await inDir(clone, { ui, lock: starting })),
      );

      expect(err.code).toBe('conflict');
      expect(ui.notices.map((n) => n.notices.map((x) => x.code))).toEqual([['repo_registered']]);
    });

    test('reads the values of repo.add from the clone once (git spawns, repos.md §2.6)', async () => {
      const clone = await unknownClone();
      await issue([DIRECT]);
      runningInstance();
      const ctx = await f.b.context({ backlog: 'acme' }, clone);
      const root = ctx.repo.root as string;

      const once = await spawnsIn(root, () => repoAddFields(root));
      const start = await spawnsIn(root, async () =>
        startOrder(await input({ ctx, ui: fakeUi({ tty: false }) })),
      );

      expect(once).toBeGreaterThan(0);
      expect(start).toBe(once);
    });

    test('a derived nick bound to another clone without an entry yields: preview, setup and workdirs use one path', async () => {
      // Eine Bindung ohne Entität, etwa nach einem gesyncten `repo rm` auf einem anderen Host.
      const orphan = join(f.b.homes.home, 'elsewhere', 'webapp');
      await mkdir(orphan, { recursive: true });
      await git(['init', '-q', '-b', 'main'], { cwd: orphan });
      await updateUserConfig(f.b.homes.backeHome, () => [
        { path: ['backlogs', f.b.name, 'repos', 'webapp'], value: orphan },
      ]);
      const clone = await candidateClone();
      await writeFile(join(clone, 'package.json'), JSON.stringify({ scripts: { test: 'vitest' } }));
      await issue([DIRECT]);
      runningInstance();
      const ui = fakeUi();

      const outcome = await startOrder(await inDir(clone, { ui }));

      expect(outcome.preview.items.map((i) => [i.repo, i.repo_source])).toEqual([
        ['code-webapp', 'context'],
      ]);
      // Die Einrichtung erkannte `verify` am Clone, nicht an der verwaisten Bindung.
      expect((await readLoopConfig(f.paths.config))?.repos['code-webapp']?.verify).toEqual([
        'npm run test',
      ]);
      // Die Arbeitsverzeichnisse lösen den Nick über die Bindung auf: derselbe Clone.
      const ctx = await f.b.context();
      expect((await locateRepo(ctx, 'code-webapp')).path).toBe(await physicalPath(clone));
      expect((await catchErrAsync(() => locateRepo(ctx, 'webapp'))).code).toBe('not_found');
    });

    test('an unbound entry without url under its nick is this repo: linked and bound without repo.add', async () => {
      await addRepo(owner, { name: 'webapp' });
      const clone = await unknownClone();
      const id = await issue([DIRECT]);
      runningInstance();

      const outcome = await startOrder(await inDir(clone, { ui: fakeUi({ tty: false }) }));

      expect(await lastOps()).toEqual([{ op: 'issue.link', id, repo: 'webapp' }]);
      const path = await physicalPath(clone);
      expect(await bindings()).toEqual({ webapp: path });
      expect(outcome.notices).toEqual([
        expect.objectContaining({ code: 'repo_registered', repo: 'webapp', path }),
      ]);
    });

    test('an order that does not need it leaves it unregistered and unbound', async () => {
      const clone = await unknownClone();
      await issue([TASK]);
      runningInstance();
      const head = await revParse(f.b.root, 'HEAD');
      const ui = fakeUi();

      const outcome = await startOrder(await inDir(clone, { ui }));

      expect(ui.steps).toEqual([]);
      expect(await revParse(f.b.root, 'HEAD')).toBe(head);
      expect(await bindings()).toBeUndefined();
      expect(outcome).not.toHaveProperty('notices');
    });
  });

  describe('a registered clone found by its remote and bound nowhere', () => {
    test('is bound after the link, without repo.add', async () => {
      const { clone } = await addCodeRepo(f, 'webapp', { local: false });
      const id = await issue([DIRECT]);
      runningInstance();

      const outcome = await startOrder(await inDir(clone, { ui: fakeUi({ tty: false }) }));

      expect(await lastOps()).toEqual([{ op: 'issue.link', id, repo: 'webapp' }]);
      expect(await bindings()).toEqual({ webapp: await physicalPath(clone) });
      // Mit lokalem Pfad gerechnet; ohne Einrichtung fehlt nur `verify`.
      expect(outcome.preview.items.map((i) => [i.repo, i.obstacle?.code])).toEqual([
        ['webapp', 'verify_missing'],
      ]);
    });

    test('an order whose issue already names it binds it without a commit', async () => {
      const { clone } = await addCodeRepo(f, 'webapp', { local: false });
      await issue([DIRECT], ['webapp']);
      runningInstance();
      const head = await revParse(f.b.root, 'HEAD');

      const outcome = await startOrder(await inDir(clone, { ui: fakeUi({ tty: false }) }));

      expect(await revParse(f.b.root, 'HEAD')).toBe(head);
      expect(await bindings()).toEqual({ webapp: await physicalPath(clone) });
      expect(outcome.preview.items.map((i) => [i.repo, i.repo_source, i.obstacle?.code])).toEqual([
        ['webapp', undefined, 'verify_missing'],
      ]);
    });
  });
});

describe('startOrder: workflow and obstacles', () => {
  test('an unknown --workflow is usage and lists the known workflows', async () => {
    await issue();
    const err = await catchErrAsync(async () =>
      startOrder(await input({ args: { ref: 'w47', workflow: 'nope' } })),
    );
    expect(err.code).toBe('usage');
    expect(`${err.message} ${err.hint ?? ''}`).toContain('direct, task');
    expect(orders()).toEqual([]);
  });

  test('obstacles are shown, not asked: the order is placed, also without a terminal', async () => {
    await issue(['backstube.workflow=nope']);
    runningInstance();
    const ui = fakeUi({ tty: false });

    const outcome = await startOrder(await input({ ui }));

    expect(ui.confirm).not.toHaveBeenCalled();
    expect(outcome.preview.obstacles).toBe(1);
    expect(outcome).toMatchObject({ created: true, order: { kind: 'sprint', ref: 'w47' } });
    expect(orders()).toEqual([['sprint', 'w47', 'active']]);
  });

  test('a dry run without config and without a resolved user is usage', async () => {
    await rm(f.paths.config);
    await issue();
    const ctx = { ...owner, user: { ...owner.user, value: undefined } };
    const err = await catchErrAsync(async () => startOrder(await input({ ctx, dryRun: true })));
    expect(err.code).toBe('usage');
  });

  test('--dry-run shows the preview only: no order, no setup, the base config without a file', async () => {
    await rm(f.paths.config);
    const id = await issue(['backstube.workflow=nope']);
    const ui = fakeUi();

    const outcome = await startOrder(
      await input({ ui, dryRun: true, args: { ref: 'w47', workflow: 'task' } }),
    );

    expect(ui.log).toEqual(['preview']);
    expect(ui.confirm).not.toHaveBeenCalled();
    expect(outcome).toEqual({ preview: ui.previews[0] });
    expect(outcome.preview.target).toEqual(SPRINT);
    expect(outcome.preview.items.map((i) => [i.id, i.obstacle?.code])).toEqual([
      [id, 'unknown_workflow'],
    ]);
    expect(existsSync(f.paths.config)).toBe(false);
    expect(orders()).toEqual([]);
  });

  test('a dry run without config knows the harness the setup would find on PATH', async () => {
    await rm(f.paths.config);
    await issue([TASK]);
    const bin = join(f.b.homes.home, 'bin');
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, 'npx'), '#!/bin/sh\n');
    await chmod(join(bin, 'npx'), 0o755);
    const ctx = { ...owner, env: { ...owner.env, PATH: bin } };

    const outcome = await startOrder(await input({ ctx, dryRun: true }));

    expect(outcome.preview.items.map((i) => i.obstacle?.code)).not.toContain('unknown_harness');
    expect(existsSync(f.paths.config)).toBe(false);
  });

  describe('proposal reference in the preview (backstube.md §2.5.7)', () => {
    const PROPOSAL = 'docs/proposals/sessions.md';

    async function draftIssue(): Promise<string> {
      await addCodeRepo(f, 'webapp', {
        files: { [PROPOSAL]: '# Sessions\n\n> **Status: Entwurf.**\n\n## 1 Ziel\n' },
      });
      owner = await f.b.context();
      return issue([TASK, `backstube.proposal=${PROPOSAL}`], ['webapp']);
    }

    test('a draft proposal is an obstacle', async () => {
      const id = await draftIssue();

      const outcome = await startOrder(await input({ dryRun: true }));

      expect(outcome.preview.items.map((i) => [i.id, i.obstacle?.code])).toEqual([
        [id, 'proposal_not_specified'],
      ]);
      expect(outcome.preview.obstacles).toBe(1);
    });

    test('an issue with an earlier run is not checked again', async () => {
      const id = await draftIssue();
      insertRun(f.db, {
        issue_id: id,
        phase: 'run',
        slot: 'bs-w1',
        harness: 'fake',
        cwd: '/x',
        handle: null,
        status: 'failed',
        started_at: '2026-06-01T10:00:00.000Z',
        heartbeat_at: '2026-06-01T10:00:00.000Z',
      });

      const outcome = await startOrder(await input({ dryRun: true }));

      expect(outcome.preview.obstacles).toBe(0);
    });

    test('a repo without a local path or an unusable repo reference stays a repo obstacle', async () => {
      await addCodeRepo(f, 'webapp', { local: false });
      owner = await f.b.context();
      await issue([TASK, `backstube.proposal=${PROPOSAL}`], ['webapp']);
      await issue([TASK, `backstube.proposal=${PROPOSAL}`, 'backstube.repo=??']);

      const outcome = await startOrder(await input({ dryRun: true }));

      expect(outcome.preview.items.map((i) => i.obstacle?.code)).not.toContain(
        'proposal_not_specified',
      );
    });
  });

  test('the preview carries the emergency brake from state.db', async () => {
    await issue();
    await setPaused({ homes: f.b.homes, backlog: 'acme', pause: true });

    const outcome = await startOrder(await input({ dryRun: true }));

    expect(outcome.preview.paused).toEqual({ all: true, repos: [] });
  });

  describe('an unreadable state.db', () => {
    const CONTENTS = [
      ['a file that is no database', 'not a database, not a database, not a database'],
      ['an empty file', ''],
    ] as const;

    /** Ersetzt `state.db` samt `-wal`/`-shm` durch `content`. */
    async function breakStateDb(content: string): Promise<void> {
      f.db.close();
      for (const suffix of ['', '-wal', '-shm']) {
        await rm(f.paths.stateDb + suffix, { force: true });
      }
      await writeFile(f.paths.stateDb, content);
    }

    test.each(CONTENTS)(
      '%s: --dry-run shows the preview with nothing paused',
      async (_n, content) => {
        await issue();
        await breakStateDb(content);

        const outcome = await startOrder(await input({ dryRun: true }));

        expect(outcome.preview.paused).toEqual({ all: false, repos: [] });
        expect(outcome.preview.items).toHaveLength(1);
        f.db = openStateDb(f.paths.stateDb).db;
      },
    );

    test('any other error reading it surfaces from --dry-run instead of showing nothing paused', async () => {
      await issue();
      f.db.close();
      for (const suffix of ['', '-wal', '-shm']) {
        await rm(f.paths.stateDb + suffix, { force: true });
      }
      // Ein Verzeichnis am Platz der Datei: kein Defekt, den `openStateDb` in die Quarantäne legte.
      await mkdir(f.paths.stateDb);
      try {
        await expect(startOrder(await input({ dryRun: true }))).rejects.toThrow();
      } finally {
        await rm(f.paths.stateDb, { recursive: true });
        f.db = openStateDb(f.paths.stateDb).db;
      }
    });

    test.each(CONTENTS)(
      '%s: start heals it as before and places the order',
      async (_n, content) => {
        await issue();
        await breakStateDb(content);
        const ac = new AbortController();
        const ui = fakeUi({ onTick: () => ac.abort() });

        const outcome = await startOrder(await input({ ui, signal: ac.signal }));

        expect(outcome).toMatchObject({ created: true, order: { kind: 'sprint', ref: 'w47' } });
        f.db = openStateDb(f.paths.stateDb).db;
        expect(orders()).toEqual([['sprint', 'w47', 'active']]);
        // Eine kaputte Datei wandert in die Quarantäne (`backstube.md §2.9.4`), eine leere nicht.
        const quarantined = (await readdir(join(f.paths.stateDb, '..'))).filter((name) =>
          name.startsWith('state.db.corrupt-'),
        );
        expect(quarantined.length > 0).toBe(content !== '');
      },
    );
  });
});

describe('startOrder: instance', () => {
  test('a running instance gets the order handed over; no engine starts', async () => {
    await issue();
    const handedTo = runningInstance();
    const ui = fakeUi();

    const outcome = await startOrder(await input({ ui }));

    expect(outcome).toMatchObject({ created: true, handedTo, order: { state: 'active' } });
    expect(ui.ticks).toEqual([]);
    expect(f.runtime.spawned).toEqual([]);
    expect(kvGet(f.db, 'tick')).toBeUndefined();
    expect(instanceStatus(f.db, lock)).toMatchObject({ running: true, pid: process.pid });
  });

  test('the order carries the defaults of the arguments', async () => {
    await issue();
    runningInstance();
    const args = { ref: 'w47', level: 'top', workflow: 'task', close: false } as const;

    const outcome = await startOrder(await input({ args }));

    expect(outcome.order).toMatchObject({ level: 'top', workflow: 'task', close: 0 });
  });

  test('a second start for the same target hands over the existing order', async () => {
    await issue();
    runningInstance();
    const first = await startOrder(await input());
    const second = await startOrder(await input());
    expect(second.created).toBe(false);
    expect(second.order?.id).toBe(first.order?.id);
    expect(orders()).toEqual([['sprint', 'w47', 'active']]);
  });

  test('a second start with obstacles continues the live order without asking, also without a terminal', async () => {
    await issue(['backstube.workflow=nope']);
    runningInstance();
    await startOrder(await input());
    const ui = fakeUi({ confirm: vi.fn(async () => false) });

    const again = await startOrder(await input({ ui }));
    const headless = await startOrder(await input({ ui: fakeUi({ tty: false }) }));

    expect(ui.confirm).not.toHaveBeenCalled();
    expect(again.created).toBe(false);
    expect(headless.created).toBe(false);
    expect(orders()).toEqual([['sprint', 'w47', 'active']]);
  });

  test('a second start with other options keeps the live order, previews it and names what it ignores', async () => {
    await issue([]);
    runningInstance();
    await startOrder(await input({ args: { ref: 'w47', workflow: 'task' } }));
    const ui = fakeUi();

    const second = await startOrder(
      await input({ ui, args: { ref: 'w47', workflow: 'direct', level: 'top', close: false } }),
    );

    expect(second).toMatchObject({ created: false, ignored: ['level', 'workflow', 'close'] });
    expect(second.preview.items.map((i) => [i.workflow, i.workflow_source])).toEqual([
      ['task', 'order'],
    ]);
    expect(listOrders(f.db)).toMatchObject([{ workflow: 'task', level: null, close: 1 }]);
  });

  test('a dry run for a target with a live order previews that order and names what it ignores', async () => {
    await issue([]);
    runningInstance();
    await startOrder(await input({ args: { ref: 'w47', workflow: 'task' } }));

    const outcome = await startOrder(
      await input({ dryRun: true, args: { ref: 'w47', workflow: 'direct' } }),
    );

    expect(outcome.order).toBeUndefined();
    expect(outcome.ignored).toEqual(['workflow']);
    expect(outcome.preview.items[0]?.workflow).toBe('task');
  });

  test('a second start with the options of the live order ignores nothing', async () => {
    await issue([]);
    runningInstance();
    const args = { ref: 'w47', workflow: 'task' };
    await startOrder(await input({ args }));
    const second = await startOrder(await input({ args }));
    expect(second.created).toBe(false);
    expect(second).not.toHaveProperty('ignored');
  });

  test('an instance that starts between the check and the engine takes the order over', async () => {
    await issue();
    const other = { host: hostname(), pid: 4242 };
    acquireInstance(f.db, { ...other, started_at: new Date().toISOString() }, lock);
    // Die Prüfung von `start` sieht den Eintrag tot, jede spätere lebend: Die andere Instanz
    // startet zwischen der Prüfung und `startEngine`.
    let checks = 0;
    const racing = { bootTime: 0, isAlive: (pid: number) => pid === other.pid && ++checks > 1 };
    const ui = fakeUi();

    const outcome = await startOrder(await input({ ui, lock: racing }));

    expect(outcome).toMatchObject({ created: true, handedTo: other, order: { state: 'active' } });
    expect(ui.ticks).toEqual([]);
    expect(f.runtime.spawned).toEqual([]);
    expect(orders()).toEqual([['sprint', 'w47', 'active']]);
  });

  test('a rival still starting is a conflict whose hint says the order is placed', async () => {
    await issue();
    const other = { host: hostname(), pid: 4242 };
    acquireInstance(f.db, { ...other, started_at: new Date().toISOString() }, lock);
    // Nur `acquireInstance` in `startEngine` sieht den Eintrag lebend; davor die Prüfung von
    // `start` und danach das erneute Lesen nicht: Die andere Instanz hat noch nichts eingetragen.
    let checks = 0;
    const starting = { bootTime: 0, isAlive: (pid: number) => pid === other.pid && ++checks === 2 };
    setLocale('en');
    try {
      const err = await catchErrAsync(async () => startOrder(await input({ lock: starting })));

      expect(err.code).toBe('conflict');
      expect(err.hint).toContain('The order is placed');
      expect(err.hint).toContain('`backe loop status` shows the instance');
      expect(orders()).toEqual([['sprint', 'w47', 'active']]);
    } finally {
      setLocale('de');
    }
  });

  test('the instance check and the placement hold the write lock of state.db', async () => {
    await issue();
    const me = runningInstance();
    const other = new DatabaseSync(f.paths.stateDb, { timeout: 0 });
    // Während `start` die Instanz prüft, will eine zweite Verbindung einen Auftrag für dasselbe
    // Ziel anlegen, wie ein paralleler `start`.
    let competing: unknown;
    const watching = {
      bootTime: 0,
      isAlive: (pid: number) => {
        try {
          insertOrder(other, SPRINT);
          competing = 'written';
        } catch (error) {
          competing = error;
        }
        return pid === me.pid;
      },
    };
    try {
      const outcome = await startOrder(await input({ lock: watching }));

      expect(competing).toMatchObject({ errcode: 5 });
      expect(outcome).toMatchObject({ created: true, handedTo: me });
      expect(orders()).toEqual([['sprint', 'w47', 'active']]);
      // Danach ist die Sperre frei.
      insertOrder(other, { kind: 'issue', ref: 'x' });
    } finally {
      other.close();
    }
  });

  test('a finished order shows its report, and the foreground ends after it', async () => {
    await f.issue({ title: 'already done', state: 'done', sprints: ['w47'] });
    await syncNow(owner, noSpawn);
    const ui = fakeUi();

    const outcome = await startOrder(await input({ ui }));

    expect(ui.reports).toHaveLength(1);
    expect(ui.reports[0]).toMatchObject({ kind: 'sprint', ref: 'w47', sprint_closed: true });
    expect(outcome.reports).toEqual(ui.reports);
    expect(ui.log.indexOf('report')).toBeLessThan(ui.log.indexOf('tick:1'));
    expect(orders()).toEqual([['sprint', 'w47', 'done']]);
  });

  test('foreground start ends with the shift closed', async () => {
    await f.issue({ title: 'already done', state: 'done', sprints: ['w47'] });
    await syncNow(owner, noSpawn);

    await startOrder(await input());

    expect(openShift(f.db)).toBeUndefined();
    expect(listShifts(f.db)).toHaveLength(1);
    expect(listShifts(f.db)[0]?.ended_at).not.toBeNull();
  });

  test('a foreground start that ends on a change after its last tick closes the shift', async () => {
    const held = await f.issue({ title: 'held back', state: 'todo', sprints: ['w47'] });
    await moveIssue(owner, held, { to: 'on_hold' });
    await syncNow(owner, noSpawn);
    // Zwischen Tick und Endprüfung zieht ein `stop` aus einem zweiten Prozess den Auftrag zurück;
    // bei laufender Instanz schließt er die Schicht nicht, und der Tick hat das Ende nicht gesehen.
    const ui = fakeUi({ onTick: () => withdrawOrder(f.db, SPRINT) });

    await startOrder(await input({ ui }));

    expect(ui.ticks.map((t) => t.tick)).toEqual([1]);
    expect(listShifts(f.db)).toHaveLength(1);
    expect(openShift(f.db)).toBeUndefined();
  });

  test('a pending merge job the queue never starts does not keep the foreground loop', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    // Der Mensch brach das Issue während seines Merges ab: Der Job steht wieder auf `pending`,
    // und die Queue startet ihn nicht, solange das Issue `cancelled` ist.
    const dropped = await f.issue({ title: 'dropped', state: 'cancelled', sprints: ['w47'] });
    await syncNow(owner, noSpawn);
    insertMergeJob(f.db, { issue_id: dropped, repo: 'webapp', target: 'main', branch: 'b' });
    const ui = fakeUi();

    const done = startOrder(await input({ ui }));
    await ui.ticked(1);
    await vi.advanceTimersByTimeAsync(f.cfg.limits.tick_s * 1000);
    await done;

    expect(orders()).toEqual([['sprint', 'w47', 'done']]);
    expect(ui.ticks.map((t) => t.tick)).toEqual([1]);
  });

  test('without an instance the loop runs in the foreground until no order is live', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    // Ein Auftrag, der hängt (sein Issue steht auf `on_hold`): Nichts läuft, sobald er
    // zurückgezogen ist.
    const held = await f.issue({ title: 'held back', state: 'todo', sprints: ['w47'] });
    await moveIssue(owner, held, { to: 'on_hold' });
    await syncNow(owner, noSpawn);
    const ui = fakeUi({
      onTick: (r) => {
        if (r.tick === 2) withdrawOrder(f.db, SPRINT);
      },
    });

    const done = startOrder(await input({ ui }));
    await ui.ticked(1);
    // Tick 1 ließ den Auftrag `stuck`: Die Schleife schläft bis `tick_s` und tickt erneut.
    await vi.advanceTimersByTimeAsync(f.cfg.limits.tick_s * 1000);
    const outcome = await done;

    expect(ui.ticks.map((t) => t.tick)).toEqual([1, 2]);
    expect(outcome).toMatchObject({ created: true, order: { state: 'active' } });
    expect(outcome.handedTo).toBeUndefined();
    expect(orders()).toEqual([['sprint', 'w47', 'stopped']]);
    expect(f.runtime.spawned).toEqual([]);
    expect(instanceStatus(f.db, lock).running).toBe(false);
  });

  test('a withdrawn order with a running phase keeps the foreground loop until the phase ends', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    // Die Session lebt, bis der Test sie ihre Phase abschließen lässt.
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    script = (spec) => ({
      kind: 'finish',
      write: async (ctx) => {
        await gate;
        await editIssue(ctx, spec.issue, { props: ['backstube.status=done'] });
      },
    });
    await issue();
    const ui = fakeUi();

    let ended = false;
    const done = startOrder(await input({ ui })).finally(() => {
      ended = true;
    });
    await ui.ticked(1);
    expect(f.runtime.spawned).toHaveLength(1);
    // Die Fake-Session richtet erst ihre Arbeitskopie ein (Sync mit echtem Fetch); die Fake-Uhr
    // darf erst danach springen, sonst läuft die Frist des Fetch ab, bevor git fertig ist.
    await f.as(f.runtime.spawned[0]?.slot as string);
    withdrawOrder(f.db, SPRINT);
    await vi.advanceTimersByTimeAsync(f.cfg.limits.tick_s * 1000);
    await ui.ticked(2);
    // Kein Auftrag mehr, aber der Run läuft: Die Schleife schläft wieder und tickt nach `tick_s`
    // erneut. Endete sie nach Tick 2, erfüllte sich `done` statt Tick 3.
    await vi.advanceTimersByTimeAsync(f.cfg.limits.tick_s * 1000);
    await Promise.race([ui.ticked(3), done]);
    expect(ended).toBe(false);
    expect(ui.ticks.map((t) => t.tick)).toEqual([1, 2, 3]);
    expect(listRuns(f.db).map((r) => r.status)).toEqual(['running']);
    expect(f.runtime.killed).toEqual([]);

    // Das Ende der Session weckt die Schleife; sie endet, sobald der Run geschlossen ist.
    release();
    await done;

    expect(ui.ticks.length).toBeGreaterThan(3);
    expect(f.runtime.killed).toEqual([]);
    expect(listRuns(f.db).map((r) => r.status)).not.toContain('running');
    expect(orders()).toEqual([['sprint', 'w47', 'stopped']]);
    expect(instanceStatus(f.db, lock).running).toBe(false);
  });

  test('an aborted foreground loop ends; the order stays active and the run stays running', async () => {
    await issue();
    const ac = new AbortController();
    const ui = fakeUi({ onTick: () => ac.abort() });

    await startOrder(await input({ ui, signal: ac.signal }));

    expect(ui.ticks.map((t) => t.tick)).toEqual([1]);
    expect(orders()).toEqual([['sprint', 'w47', 'active']]);
    expect(listRuns(f.db).map((r) => r.status)).toEqual(['running']);
    expect(f.runtime.killed).toHaveLength(1);
    expect(instanceStatus(f.db, lock).running).toBe(false);
  });

  test('a start on a lost state.db still reconstructs the runs of held issues', async () => {
    const held = await f.issue({
      title: 'held',
      assignee: 'bs-w1',
      state: 'in_progress',
      sprints: ['w47'],
      props: [TASK, 'backstube.status=running'],
    });
    await syncNow(owner, noSpawn);
    f.db.close();
    for (const suffix of ['', '-wal', '-shm']) await rm(f.paths.stateDb + suffix, { force: true });
    const ac = new AbortController();
    const ui = fakeUi({ onTick: () => ac.abort() });

    await startOrder(await input({ ui, signal: ac.signal }));

    f.db = openStateDb(f.paths.stateDb).db;
    const journal = readJournal(f.db, { limit: 100 }).events;
    expect(journal.filter((e) => e.action === 'reconstruct_run').map((e) => e.issue_id)).toEqual([
      held,
      held,
    ]);
    expect(kvGet(f.db, RECONSTRUCT_KEY)).toBeUndefined();
  });
});

describe('runService', () => {
  test('without config it is usage with a hint on backe loop init', async () => {
    setLocale('en');
    try {
      await rm(f.paths.config);
      const { homes, env, backlog, runtimes, signal } = await input();
      const err = await catchErrAsync(() =>
        runService({ homes, env, backlog, runtimes, lock, signal, ui: fakeUi() }),
      );
      expect(err.code).toBe('usage');
      expect(err.hint).toContain('backe loop init');
    } finally {
      setLocale('de');
    }
  });

  test('with config it runs without orders until the signal aborts', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const ac = new AbortController();
    const ui = fakeUi({
      onTick: (r) => {
        if (r.tick === 2) ac.abort();
      },
    });
    const done = runService({
      homes: f.b.homes,
      env: f.b.env,
      backlog: 'acme',
      runtimes: { acp: f.runtime },
      lock,
      sync: noSpawn,
      watch: fakeWatcher().watch,
      ui,
      signal: ac.signal,
    });
    await ui.ticked(1);
    await vi.advanceTimersByTimeAsync(f.cfg.limits.tick_s * 1000);
    await done;

    expect(ui.ticks.map((t) => [t.tick, t.actions])).toEqual([
      [1, []],
      [2, []],
    ]);
    expect(instanceStatus(f.db, lock).running).toBe(false);
  });
});

describe('backlog format 1 (rueckfragen.md §2.11.6)', () => {
  /** Setzt den Backlog auf Formatversion 1 zurück, gepusht und bei `backstube` angekommen. */
  async function formatOne(): Promise<void> {
    const text = await readFile(join(f.b.root, BACKLOG_CONFIG), 'utf8');
    await executeWrite(owner, {
      kind: 'manual',
      subject: 'format 1',
      changes: [{ path: BACKLOG_CONFIG, content: text.replace(/"version": \d+/, '"version": 1') }],
    });
    await syncNow(owner, noSpawn);
    await syncNow(await f.as('backstube'), noSpawn);
  }

  test('start refuses before preview and order, with the hint on backe backlog migrate', async () => {
    await issue();
    await formatOne();
    const ui = fakeUi();

    const err = await catchErrAsync(async () => startOrder(await input({ ui })));

    expect(err.code).toBe('validation');
    expect(err.hint).toBe('backe backlog migrate');
    expect(ui.log).toEqual([]);
    expect(listOrders(f.db)).toEqual([]);
  });

  test('a dry run refuses as well', async () => {
    await formatOne();
    const err = await catchErrAsync(async () => startOrder(await input({ dryRun: true })));
    expect(err.hint).toBe('backe backlog migrate');
  });

  test('run refuses before the engine starts', async () => {
    await formatOne();
    const { homes, env, backlog, runtimes, signal } = await input();

    const err = await catchErrAsync(() =>
      runService({ homes, env, backlog, runtimes, lock, signal, ui: fakeUi() }),
    );

    expect(err.code).toBe('validation');
    expect(err.hint).toBe('backe backlog migrate');
    expect(instanceStatus(f.db, lock).running).toBe(false);
  });
});

describe('stopOrder', () => {
  /** Beginn der Schicht in den Tests zu `stop`: gesetzte Uhr statt Wanduhr. */
  const OPENED = new Date('2026-06-01T10:00:00.000Z');

  test('without a target it withdraws the order of the context sprint; running phases stay', async () => {
    await issue();
    f.order('sprint', 'w47');
    const engine = await startEngine({
      homes: f.b.homes,
      env: f.b.env,
      backlog: 'acme',
      runtimes: { acp: f.runtime },
      lock,
      sync: noSpawn,
    });
    engines.push(engine);
    await engine.tick();
    expect(f.runtime.spawned).toHaveLength(1);

    const stopped = await stopOrder({
      homes: f.b.homes,
      backlog: 'acme',
      ctx: await f.b.context({ sprint: 'w47' }),
      args: {},
    });

    expect(stopped).toMatchObject({ kind: 'sprint', ref: 'w47', state: 'stopped' });
    await engine.tick();
    const journal = readJournal(engine.deps.db, { limit: 100 }).events;
    expect(journal.filter((e) => e.action === 'kill')).toEqual([]);
    expect(f.runtime.killed).toEqual([]);
    expect(listRuns(f.db).map((r) => r.status)).toEqual(['running']);
  });

  test('stop without a running instance closes the shift when nothing is left', async () => {
    f.order('sprint', 'w47');
    recordShift(f.db, new Map(), OPENED);
    expect(openShift(f.db)).toBeDefined();

    await stopOrder({ homes: f.b.homes, backlog: 'acme', ctx: owner, args: { ref: 'w47' } });

    expect(openShift(f.db)).toBeUndefined();
  });

  test('stop with a running instance leaves the shift to the next tick of the instance', async () => {
    runningInstance();
    f.order('sprint', 'w47');
    recordShift(f.db, new Map(), OPENED);

    await stopOrder({ homes: f.b.homes, backlog: 'acme', ctx: owner, args: { ref: 'w47' } });

    expect(openShift(f.db)).toBeDefined();
  });

  test('without a live order it is not_found', async () => {
    const err = await catchErrAsync(() =>
      stopOrder({ homes: f.b.homes, backlog: 'acme', ctx: owner, args: { ref: 'w47' } }),
    );
    expect(err.code).toBe('not_found');
  });

  test('without a state.db it is not_found and creates none', async () => {
    f.db.close();
    for (const suffix of ['', '-wal', '-shm']) await rm(f.paths.stateDb + suffix, { force: true });
    const err = await catchErrAsync(() =>
      stopOrder({ homes: f.b.homes, backlog: 'acme', ctx: owner, args: { ref: 'w47' } }),
    );
    expect(err.code).toBe('not_found');
    expect(existsSync(f.paths.stateDb)).toBe(false);
  });
});
