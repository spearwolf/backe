import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { tempDir } from '../../test/helpers/backlog.ts';
import { BackeError } from '../core/errors.ts';
import { openStateDb, openStateDbReadOnly } from './db/open.ts';
import { SCHEMA_VERSION } from './db/schema.ts';
import { kvDelete, kvGet, kvSet, RECONSTRUCT_KEY } from './db/tables.ts';
import { loopPaths } from './paths.ts';
import { pauseRepoFor, readPausedReason, setPaused } from './pause.ts';
import { readPaused } from './snapshot.ts';

const BACKLOG = 'acme';

async function homes(withConfig = true, extra: Record<string, unknown> = {}) {
  const backeHome = await tempDir();
  const h = { home: backeHome, backeHome };
  if (withConfig) {
    const { config } = loopPaths(h, BACKLOG);
    await mkdir(dirname(config), { recursive: true });
    await writeFile(
      config,
      JSON.stringify({
        human: 'spw',
        harness: 'fake',
        harnesses: { fake: { runtime: 'acp', command: ['fake'] } },
        ...extra,
      }),
    );
  }
  return h;
}

async function failure(p: Promise<unknown>): Promise<BackeError> {
  const err = await p.catch((e: unknown) => e);
  expect(err).toBeInstanceOf(BackeError);
  return err as BackeError;
}

function stored(h: Awaited<ReturnType<typeof homes>>) {
  const db = openStateDbReadOnly(loopPaths(h, BACKLOG).stateDb);
  if (db === undefined) throw new Error('state.db fehlt');
  try {
    return readPaused(db);
  } finally {
    db.close();
  }
}

test('pause without repo sets all', async () => {
  const h = await homes();
  const r = await setPaused({ homes: h, backlog: BACKLOG, pause: true });
  expect(r).toEqual({ paused: { all: true, repos: [] } });
  expect(stored(h)).toEqual(r.paused);
});

test('pause with repo adds it once, sorted', async () => {
  const h = await homes();
  const pause = (repo: string) => setPaused({ homes: h, backlog: BACKLOG, pause: true, repo });
  await pause('webapp');
  await pause('webapp');
  const r = await pause('api');
  expect(r).toEqual({ paused: { all: false, repos: ['api', 'webapp'] } });
  expect(stored(h)).toEqual(r.paused);
});

test('resume without repo clears everything', async () => {
  const h = await homes();
  await setPaused({ homes: h, backlog: BACKLOG, pause: true });
  await setPaused({ homes: h, backlog: BACKLOG, pause: true, repo: 'x' });
  const r = await setPaused({ homes: h, backlog: BACKLOG, pause: false });
  expect(r).toEqual({ paused: { all: false, repos: [] } });
  expect(stored(h)).toEqual(r.paused);
});

test('resume with repo removes only that repo and keeps all', async () => {
  const h = await homes();
  await setPaused({ homes: h, backlog: BACKLOG, pause: true });
  await setPaused({ homes: h, backlog: BACKLOG, pause: true, repo: 'x' });
  const r = await setPaused({ homes: h, backlog: BACKLOG, pause: false, repo: 'x' });
  expect(r).toEqual({ paused: { all: true, repos: [] } });
});

test('missing state.db is created, its runs still to be reconstructed (backstube.md §2.9.4)', async () => {
  const h = await homes();
  const { stateDb } = loopPaths(h, BACKLOG);
  expect(existsSync(stateDb)).toBe(false);
  await setPaused({ homes: h, backlog: BACKLOG, pause: true });
  expect(existsSync(stateDb)).toBe(true);
  const { db } = openStateDb(stateDb);
  try {
    expect(kvGet(db, 'schema_version')).toBe(String(SCHEMA_VERSION));
    expect(kvGet(db, RECONSTRUCT_KEY)).toBe('1');
    kvDelete(db, RECONSTRUCT_KEY);
  } finally {
    db.close();
  }
  await setPaused({ homes: h, backlog: BACKLOG, pause: false });
  const again = openStateDb(stateDb).db;
  try {
    expect(kvGet(again, RECONSTRUCT_KEY)).toBeUndefined();
  } finally {
    again.close();
  }
});

test('an invalid repo name is validation with a hint and creates nothing', async () => {
  const h = await homes();
  for (const repo of ['', '-x', 'Web App', 'a/b']) {
    const err = await failure(setPaused({ homes: h, backlog: BACKLOG, pause: true, repo }));
    expect([err.code, err.hint]).toEqual(['validation', expect.stringContaining('a-z')]);
  }
  expect(existsSync(loopPaths(h, BACKLOG).stateDb)).toBe(false);
});

test('with repos in the config, an unknown repo is validation naming the known ones', async () => {
  const h = await homes(true, { repos: { webapp: {}, api: {} } });
  const err = await failure(setPaused({ homes: h, backlog: BACKLOG, pause: true, repo: 'other' }));
  expect([err.code, err.hint]).toEqual(['validation', expect.stringContaining('api, webapp')]);
  const resume = setPaused({ homes: h, backlog: BACKLOG, pause: false, repo: 'other' });
  expect((await failure(resume)).code).toBe('validation');
  expect(existsSync(loopPaths(h, BACKLOG).stateDb)).toBe(false);
  const ok = await setPaused({ homes: h, backlog: BACKLOG, pause: true, repo: 'api' });
  expect(ok.paused.repos).toEqual(['api']);
});

test('a paused repo that left the config can still be resumed', async () => {
  const h = await homes();
  await setPaused({ homes: h, backlog: BACKLOG, pause: true, repo: 'gone' });
  const { config } = loopPaths(h, BACKLOG);
  const raw = JSON.parse(await readFile(config, 'utf8'));
  await writeFile(config, JSON.stringify({ ...raw, repos: { webapp: {} } }));
  const r = await setPaused({ homes: h, backlog: BACKLOG, pause: false, repo: 'gone' });
  expect(r.paused.repos).toEqual([]);
});

test('missing config.jsonc is not_found and creates nothing', async () => {
  const h = await homes(false);
  const err = await setPaused({ homes: h, backlog: BACKLOG, pause: true }).catch((e) => e);
  expect(err).toBeInstanceOf(BackeError);
  expect((err as BackeError).code).toBe('not_found');
  expect(existsSync(loopPaths(h, BACKLOG).stateDb)).toBe(false);
});

describe('a pause of the Backstube itself (backstube.md §2.6.3)', () => {
  const reason = { kind: 'verify_base', target: 'main', sha: 'abc', log: '/logs/x.log' } as const;
  const reasonOf = (h: Awaited<ReturnType<typeof homes>>, repo: string) => {
    const db = openStateDbReadOnly(loopPaths(h, BACKLOG).stateDb);
    if (db === undefined) throw new Error('state.db fehlt');
    try {
      return readPausedReason(db, repo);
    } finally {
      db.close();
    }
  };
  const pausedByBackstube = async (...repos: string[]) => {
    const h = await homes(true, { repos: Object.fromEntries(repos.map((r) => [r, {}])) });
    const { db } = openStateDb(loopPaths(h, BACKLOG).stateDb);
    try {
      for (const repo of repos) pauseRepoFor(db, repo, reason);
    } finally {
      db.close();
    }
    return h;
  };

  test('pauses the repo next to what is paused already and keeps the reason', async () => {
    const h = await pausedByBackstube('api', 'webapp');

    expect(stored(h)).toEqual({ all: false, repos: ['api', 'webapp'] });
    expect(reasonOf(h, 'webapp')).toEqual(reason);
  });

  test('resume --repo lifts it and forgets the reason of that repo only', async () => {
    const h = await pausedByBackstube('api', 'webapp');

    await setPaused({ homes: h, backlog: BACKLOG, pause: false, repo: 'webapp' });

    expect(stored(h)).toEqual({ all: false, repos: ['api'] });
    expect(reasonOf(h, 'webapp')).toBeUndefined();
    expect(reasonOf(h, 'api')).toEqual(reason);
  });

  test('resume without repo forgets every reason; pausing keeps them', async () => {
    const h = await pausedByBackstube('api', 'webapp');

    await setPaused({ homes: h, backlog: BACKLOG, pause: true });
    expect(reasonOf(h, 'api')).toEqual(reason);

    await setPaused({ homes: h, backlog: BACKLOG, pause: false });
    expect(reasonOf(h, 'api')).toBeUndefined();
    expect(reasonOf(h, 'webapp')).toBeUndefined();
  });
});

describe('a pause by the brake on harness failures (backstube.md §2.6.5)', () => {
  test('resume without repo forgets its reason and every count; resume --repo keeps them', async () => {
    const h = await homes(true, { repos: { api: {} } });
    const at = loopPaths(h, BACKLOG).stateDb;
    const { db } = openStateDb(at);
    try {
      kvSet(db, 'paused', JSON.stringify({ all: true, repos: ['api'] }));
      kvSet(db, 'paused_harness', JSON.stringify({ harness: 'claude', runs: ['a', 'b', 'c'] }));
      kvSet(db, 'harness_dry:opencode', JSON.stringify(['d']));
    } finally {
      db.close();
    }
    const kv = (key: string) => {
      const ro = openStateDbReadOnly(at);
      try {
        return ro === undefined ? undefined : kvGet(ro, key);
      } finally {
        ro?.close();
      }
    };

    await setPaused({ homes: h, backlog: BACKLOG, pause: false, repo: 'api' });
    expect(kv('paused_harness')).toBeDefined();
    expect(kv('harness_dry:opencode')).toBeDefined();

    await setPaused({ homes: h, backlog: BACKLOG, pause: false });
    expect(kv('paused_harness')).toBeUndefined();
    expect(kv('harness_dry:opencode')).toBeUndefined();
  });
});
