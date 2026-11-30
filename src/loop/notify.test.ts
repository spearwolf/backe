import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { tempDir } from '../../test/helpers/backlog.ts';
import type { LoopConfig } from './config.ts';
import { openStateDb } from './db/open.ts';
import { readJournal } from './journal.ts';
import { createNotifier, type Notice } from './notify.ts';

const CAPTURE = join(process.cwd(), 'test/fixtures/notify-capture.sh');

async function setup(notify: LoopConfig['notify'], env: Record<string, string> = {}) {
  const dir = await tempDir();
  const { db } = openStateDb(join(dir, 'state.db'));
  const cfg = { notify } as LoopConfig;
  return { dir, db, cfg, env, out: join(dir, 'out.txt') };
}

const journal = (db: Parameters<typeof readJournal>[0]) =>
  readJournal(db, { limit: 10 }).events.map((e) => ({
    action: e.action,
    rule: e.rule,
    issue: e.issue_id,
    status: e.status,
    payload: JSON.parse(e.payload_json ?? 'null'),
  }));

const notice = (over: Partial<Notice> = {}): Notice => ({
  event: 'escalated',
  rule: '2.4',
  issue: 'bck-0000a',
  order: 3,
  text: 'hello human',
  ...over,
});

describe('with a real process', () => {
  test('passes text on stdin and event, issue, order as env', async () => {
    const s = await setup(undefined, {
      BACKE_LOOP_PHASE: 'inherited',
      BACKE_LOOP_ORDER: '99',
      KEEP: 'yes',
    });
    s.cfg.notify = { command: [CAPTURE, s.out] };
    await createNotifier({ cfg: s.cfg, db: s.db, env: s.env, tick: () => 7 })(notice());
    expect(await readFile(s.out, 'utf8')).toBe(
      'hello human--\nEVENT=escalated\nISSUE=bck-0000a\nORDER=3\nPHASE=<unset>\n',
    );
    expect(journal(s.db)).toEqual([
      {
        action: 'notify',
        rule: '2.4',
        issue: 'bck-0000a',
        status: 'succeeded',
        payload: { event: 'escalated', exit_code: 0 },
      },
    ]);
  });

  test('omits BACKE_LOOP_ISSUE and BACKE_LOOP_ORDER when absent', async () => {
    const s = await setup(undefined, { BACKE_LOOP_ISSUE: 'inherited' });
    s.cfg.notify = { command: [CAPTURE, s.out] };
    await createNotifier({ cfg: s.cfg, db: s.db, env: s.env, tick: () => 1 })(
      notice({ event: 'done', issue: undefined, order: undefined }),
    );
    expect(await readFile(s.out, 'utf8')).toContain('EVENT=done\nISSUE=<unset>\nORDER=<unset>\n');
  });

  test('journals a non-zero exit as failed with exit_code and resolves', async () => {
    const s = await setup(undefined);
    s.cfg.notify = { command: [CAPTURE, s.out, '3'] };
    await createNotifier({ cfg: s.cfg, db: s.db, env: s.env, tick: () => 1 })(notice());
    expect(journal(s.db)).toMatchObject([
      { status: 'failed', payload: { event: 'escalated', exit_code: 3 } },
    ]);
  });

  test('journals a missing command as failed and resolves', async () => {
    const s = await setup({ command: ['/nonexistent/notify-command'] });
    await createNotifier({ cfg: s.cfg, db: s.db, env: s.env, tick: () => 1 })(notice());
    const [row] = journal(s.db);
    expect(row?.status).toBe('failed');
    expect(row?.payload.event).toBe('escalated');
    expect(row?.payload.error).toContain('ENOENT');
  });
});

describe('without a process', () => {
  test('skips events not listed in notify.events', async () => {
    const spawn = vi.fn();
    const s = await setup({ command: ['x'], events: ['done'] });
    await createNotifier({
      cfg: s.cfg,
      db: s.db,
      env: s.env,
      tick: () => 1,
      spawn: spawn as never,
    })(notice());
    expect(spawn).not.toHaveBeenCalled();
    expect(journal(s.db)).toEqual([]);
  });

  test('without notify config does nothing', async () => {
    const spawn = vi.fn();
    const s = await setup(undefined);
    await createNotifier({
      cfg: s.cfg,
      db: s.db,
      env: s.env,
      tick: () => 1,
      spawn: spawn as never,
    })(notice());
    expect(spawn).not.toHaveBeenCalled();
    expect(journal(s.db)).toEqual([]);
  });

  test('journals a throwing spawn as failed and resolves', async () => {
    const s = await setup({ command: ['x'] });
    await createNotifier({
      cfg: s.cfg,
      db: s.db,
      env: s.env,
      tick: () => 1,
      spawn: (() => {
        throw new Error('no fork');
      }) as never,
    })(notice());
    expect(journal(s.db)).toMatchObject([{ status: 'failed', payload: { error: 'no fork' } }]);
  });

  test('journals death by signal as failed', async () => {
    const s = await setup({ command: ['x'] });
    const child = Object.assign(new EventEmitter(), { pid: 1, stdin: new PassThrough() });
    const done = createNotifier({
      cfg: s.cfg,
      db: s.db,
      env: s.env,
      tick: () => 1,
      spawn: (() => child) as never,
    })(notice());
    child.emit('exit', null, 'SIGTERM');
    await done;
    expect(journal(s.db)).toMatchObject([
      { status: 'failed', payload: { error: 'signal SIGTERM' } },
    ]);
  });

  describe('timeout', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    test('kills the process group after 10 s', async () => {
      const s = await setup({ command: ['x'] });
      const child = Object.assign(new EventEmitter(), {
        pid: 4242,
        stdin: new PassThrough(),
      }) as unknown as ChildProcess;
      const kill = vi.fn();
      let resolved = false;
      const done = createNotifier({
        cfg: s.cfg,
        db: s.db,
        env: s.env,
        tick: () => 1,
        spawn: (() => child) as never,
        kill: kill as never,
      })(notice()).then(() => {
        resolved = true;
      });
      vi.advanceTimersByTime(9_999);
      expect(kill).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(kill).toHaveBeenCalledWith(-4242, 'SIGKILL');
      await done;
      expect(resolved).toBe(true);
      expect(journal(s.db)).toMatchObject([
        { status: 'failed', payload: { event: 'escalated', error: 'timeout' } },
      ]);
    });

    test('a group that is already gone does not break the timeout', async () => {
      const s = await setup({ command: ['x'] });
      const child = Object.assign(new EventEmitter(), { pid: 1, stdin: new PassThrough() });
      const done = createNotifier({
        cfg: s.cfg,
        db: s.db,
        env: s.env,
        tick: () => 1,
        spawn: (() => child) as never,
        kill: (() => {
          throw new Error('ESRCH');
        }) as never,
      })(notice());
      vi.advanceTimersByTime(10_000);
      await done;
      expect(journal(s.db)).toMatchObject([{ payload: { error: 'timeout' } }]);
    });
  });
});
