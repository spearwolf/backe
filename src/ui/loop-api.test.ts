import { readFile, rm, writeFile } from 'node:fs/promises';
import { cli } from '../../test/e2e/cli.ts';
import { tempDir } from '../../test/helpers/backlog.ts';
import { type LoopFixture, loopFixture } from '../../test/helpers/loop.ts';
import { startUi, type UiHarness } from '../../test/helpers/ui.ts';
import { endShift, insertShift } from '../loop/db/tables.ts';
import { journalSkip } from '../loop/journal.ts';
import { openSnapshot } from '../services/read.ts';
import type { StartInput } from './context.ts';

// Durchreichender Spy: zeigt, ob `GET …/loop` das Backlog selbst lädt.
vi.mock('../services/read.ts', async (original) => {
  const mod = await original<typeof import('../services/read.ts')>();
  return { ...mod, openSnapshot: vi.fn(mod.openSnapshot) };
});

let f: LoopFixture;
let ui: UiHarness;
let issue: string;

const cliEnv = () =>
  ({ ...f.b.env, BACKE_USER: 'spw', BACKE_LANG: 'en' }) as Record<string, string>;

async function startFor(
  env: StartInput['env'],
  flags: StartInput['flags'] = { as: 'spw' },
): Promise<UiHarness> {
  return startUi({ cwd: await tempDir(), env, flags, start: 'acme' });
}

async function removeStateDb(): Promise<void> {
  for (const suffix of ['', '-wal', '-shm'])
    await rm(`${f.paths.stateDb}${suffix}`, { force: true });
}

beforeEach(async () => {
  f = await loopFixture();
  issue = await f.issue({ title: 'Task', state: 'todo' });
  for (const n of [1, 2, 3]) {
    journalSkip(f.db, { tick: n, issue_id: issue, action: 'hold', rule: '2.1' }, `reason ${n}`);
  }
  ui = await startFor(f.b.env);
});
afterEach(async () => {
  await ui.close();
  if (f.db.isOpen) f.db.close();
});

describe('GET /api/b/<b>/loop', () => {
  test('equals backe loop status --format json', async () => {
    const res = await ui.get('/api/b/acme/loop');
    const status = await cli(['loop', 'status', '--format', 'json'], {
      env: cliEnv(),
      cwd: f.b.root,
    });
    expect(status.code).toBe(0);
    expect([res.status, res.json()]).toEqual([200, JSON.parse(status.stdout)]);
  });

  test('with a live watcher it takes the backlog from its snapshot and loads nothing', async () => {
    vi.mocked(openSnapshot).mockClear();
    expect((await ui.get('/api/b/acme/loop')).status).toBe(200);
    // Ohne Event-Stream läuft kein Watcher: Das Lesemodell lädt das Backlog selbst.
    expect(openSnapshot).toHaveBeenCalledTimes(1);

    const stream = await ui.events('/api/b/acme/events');
    try {
      await stream.until((frames) => frames.some((x) => x.event === 'loop'));
      vi.mocked(openSnapshot).mockClear();
      const res = await ui.get('/api/b/acme/loop');
      expect([res.status, res.json().scope]).toEqual([200, []]);
      expect(openSnapshot).not.toHaveBeenCalled();
    } finally {
      stream.close();
    }
  });

  test('without config.jsonc answers not_found', async () => {
    await rm(f.paths.config);
    const res = await ui.get('/api/b/acme/loop');
    expect([res.status, res.json().error.code]).toEqual([404, 'not_found']);
  });

  test('with ?shift= answers that shift, an unknown one is not_found', async () => {
    insertShift(f.db, 'u1', '2026-06-01T08:00:00.000Z');
    endShift(f.db, 'u1', '2026-06-01T09:00:00.000Z');
    insertShift(f.db, 'u2', '2026-06-01T10:00:00.000Z');
    const past = await ui.get('/api/b/acme/loop?shift=u1');
    expect([past.status, past.json().shift?.id, past.json().shifts.length]).toEqual([200, 'u1', 2]);
    expect((await ui.get('/api/b/acme/loop')).json().shift.id).toBe('u2');
    const status = await cli(['loop', 'status', '--format', 'json'], {
      env: cliEnv(),
      cwd: f.b.root,
    });
    expect(JSON.parse(status.stdout)).toMatchObject({
      shift: { id: 'u2' },
      shifts: [{ id: 'u2' }, { id: 'u1' }],
    });
    expect((await ui.get('/api/b/acme/loop?shift=')).json().shift.id).toBe('u2');
    const res = await ui.get('/api/b/acme/loop?shift=nope');
    expect([res.status, res.json().error.code]).toEqual([404, 'not_found']);
  });

  test('without state.db answers empty lists and a stopped instance', async () => {
    f.db.close();
    await removeStateDb();
    const res = await ui.get('/api/b/acme/loop');
    expect(res.status).toBe(200);
    expect(res.json()).toMatchObject({ instance: { running: false }, runs: [], queues: [] });
  });
});

describe('GET /api/b/<b>/loop/journal', () => {
  const log = async (...extra: string[]) => {
    const r = await cli(['loop', 'log', issue, '--format', 'json', ...extra], {
      env: cliEnv(),
      cwd: f.b.root,
    });
    expect(r.code).toBe(0);
    return JSON.parse(r.stdout);
  };

  test('equals backe loop log with a limit and pages with before', async () => {
    const first = await ui.get(`/api/b/acme/loop/journal?issue=${issue}&limit=2`);
    expect([first.status, first.json()]).toEqual([200, await log('--limit', '2')]);
    const next = first.json().next_before;
    expect(next).toBeTypeOf('number');
    const second = await ui.get(`/api/b/acme/loop/journal?issue=${issue}&limit=2&before=${next}`);
    expect(second.json()).toEqual(await log('--limit', '2', '--before', String(next)));
  });

  test('without issue returns the whole journal', async () => {
    const res = await ui.get('/api/b/acme/loop/journal');
    expect(res.status).toBe(200);
    expect(res.json().events).toHaveLength(3);
  });

  test('without config.jsonc answers not_found', async () => {
    await rm(f.paths.config);
    const res = await ui.get('/api/b/acme/loop/journal');
    expect([res.status, res.json().error.code]).toEqual([404, 'not_found']);
  });

  test('without state.db answers an empty page', async () => {
    f.db.close();
    await removeStateDb();
    const res = await ui.get('/api/b/acme/loop/journal');
    expect([res.status, res.json()]).toEqual([200, { events: [] }]);
  });

  test.each(['limit=1001', 'limit=0', 'limit=x', 'before=x', 'before=0'])(
    'rejects %s with usage',
    async (query) => {
      const res = await ui.get(`/api/b/acme/loop/journal?${query}`);
      expect([res.status, res.json().error.code]).toEqual([400, 'usage']);
    },
  );
});

describe('loop_pause and loop_resume', () => {
  const tool = (name: string, body: unknown) => ui.post(`/api/b/acme/tools/${name}`, body);

  test('pause everything, then resume', async () => {
    const paused = await tool('loop_pause', {});
    expect([paused.status, paused.json()]).toEqual([200, { paused: { all: true, repos: [] } }]);
    expect((await ui.get('/api/b/acme/loop')).json().paused).toEqual({ all: true, repos: [] });
    const resumed = await tool('loop_resume', {});
    expect(resumed.json()).toEqual({ paused: { all: false, repos: [] } });
    expect((await ui.get('/api/b/acme/loop')).json().paused.all).toBe(false);
  });

  test('pause and resume one repo', async () => {
    const paused = await tool('loop_pause', { repo: 'webapp' });
    expect(paused.json()).toEqual({ paused: { all: false, repos: ['webapp'] } });
    expect((await ui.get('/api/b/acme/loop')).json().paused.repos).toEqual(['webapp']);
    const resumed = await tool('loop_resume', { repo: 'webapp' });
    expect(resumed.json()).toEqual({ paused: { all: false, repos: [] } });
  });

  test('an invalid or unknown repo is validation with a hint', async () => {
    const bad = await tool('loop_pause', { repo: 'Web App' });
    expect([bad.status, bad.json().error.code]).toEqual([400, 'validation']);
    expect(bad.json().error.hint).toContain('a-z');

    const raw = JSON.parse(await readFile(f.paths.config, 'utf8'));
    await writeFile(f.paths.config, JSON.stringify({ ...raw, repos: { webapp: {} } }));
    const unknown = await tool('loop_resume', { repo: 'api' });
    expect([unknown.status, unknown.json().error.code]).toEqual([400, 'validation']);
    expect(unknown.json().error.message).toContain('api');
    expect(unknown.json().error.hint).toContain(': webapp');
  });

  test('a reading identity gets usage', async () => {
    const reader = await startFor(f.b.env, { as: 'nobody' });
    try {
      const res = await reader.post('/api/b/acme/tools/loop_pause', {});
      expect([res.status, res.json().error.code]).toEqual([400, 'usage']);
    } finally {
      await reader.close();
    }
  });
});
