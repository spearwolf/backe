import { tempDir } from '../../test/helpers/backlog.ts';
import { BackeError } from '../core/errors.ts';
import { openStateDb, openStateDbReadOnly } from './db/open.ts';
import { insertRun, kvSet, selectStepEvents } from './db/tables.ts';
import { guard } from './guard.ts';
import { loopPaths } from './paths.ts';
import type { SessionMode } from './runtime/types.ts';

const BACKLOG = 'acme';
const RUN = 'bs-bck-aaaaa-build-1';

const hook = (command: unknown, tool = 'Bash') =>
  JSON.stringify({ tool_name: tool, tool_input: { command } });

async function homes() {
  const backeHome = await tempDir();
  return { home: backeHome, backeHome };
}

/** Eine `state.db` mit dem Run der Session, so wie die Engine sie führt. */
function withRun(h: Awaited<ReturnType<typeof homes>>): void {
  const { db } = openStateDb(loopPaths(h, BACKLOG).stateDb);
  try {
    kvSet(db, 'tick', '7');
    insertRun(db, {
      id: RUN,
      issue_id: 'bck-aaaaa',
      phase: 'build',
      slot: 'bs-w1',
      harness: 'claude-acp',
      cwd: '/work/wt',
      handle: null,
      status: 'running',
      started_at: '2026-12-06T10:00:00.000Z',
      heartbeat_at: '2026-12-06T10:00:00.000Z',
    });
  } finally {
    db.close();
  }
}

function journal(h: Awaited<ReturnType<typeof homes>>) {
  const db = openStateDbReadOnly(loopPaths(h, BACKLOG).stateDb);
  if (db === undefined) return [];
  try {
    return selectStepEvents(db, { limit: 10 });
  } finally {
    db.close();
  }
}

const input = (
  h: Awaited<ReturnType<typeof homes>>,
  text: string,
  mode: SessionMode = 'worktree',
) => ({
  homes: h,
  backlog: BACKLOG,
  mode,
  run: RUN,
  hook: text,
});

describe('guard: the fixed blocklist as a PreToolUse hook (backstube.md §2.11.2)', () => {
  test('lets a command through that the blocklist does not bar, without a journal entry', async () => {
    const h = await homes();
    withRun(h);

    expect(await guard(input(h, hook('pnpm run build && rm -rf dist > /dev/null')))).toEqual({});
    expect(journal(h)).toEqual([]);
  });

  test('names the barred part and journals it as a runtime permission of the run', async () => {
    const h = await homes();
    withRun(h);

    expect(await guard(input(h, hook('pnpm test && git push origin main')))).toEqual({
      blocked: 'git push origin main',
    });
    expect(journal(h)).toMatchObject([
      {
        tick: 7,
        issue_id: 'bck-aaaaa',
        run_id: RUN,
        action: 'permission',
        rule: 'runtime',
        status: 'skipped',
      },
    ]);
    expect(JSON.parse(journal(h)[0]?.payload_json ?? '')).toEqual({
      view: { kind: 'execute', paths: [], command: 'pnpm test && git push origin main' },
      reason: 'denylist',
    });
  });

  test('mode repo bars git that writes', async () => {
    const h = await homes();
    withRun(h);

    expect(await guard(input(h, hook('git commit -m x'), 'repo'))).toEqual({
      blocked: 'git commit -m x',
    });
  });

  test('still blocks without a state.db and creates none', async () => {
    const h = await homes();

    expect(await guard(input(h, hook('git push')))).toEqual({ blocked: 'git push' });
    expect(openStateDbReadOnly(loopPaths(h, BACKLOG).stateDb)).toBeUndefined();
  });

  test('a call without a shell command passes', async () => {
    const h = await homes();

    expect(await guard(input(h, JSON.stringify({ tool_name: 'Read', tool_input: {} })))).toEqual(
      {},
    );
  });

  test('input that is no hook JSON fails closed', async () => {
    const h = await homes();

    const err = await guard(input(h, 'not json')).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BackeError);
    expect((err as BackeError).exitCode).toBe(2);
  });

  test('a mode it does not know fails closed', async () => {
    const h = await homes();
    const err = await guard(input(h, hook('ls'), 'elsewhere' as never)).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'validation' });
  });
});
