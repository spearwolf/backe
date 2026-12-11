import { type LoopFixture, loopFixture } from '../../../test/helpers/loop.ts';
import type { Issue } from '../../core/schemas.ts';
import { setLocale } from '../../i18n/locale.ts';
import { insertRun, listOrders, listRuns } from '../../loop/db/tables.ts';
import { openSnapshot } from '../../services/read.ts';
import type { CliIo } from '../io.ts';
import { run } from '../run.ts';

let f: LoopFixture;

/** `backe <argv>` im Prozess; mit `answers` in einem Terminal, das sie der Reihe nach gibt. */
async function backe(argv: string[], answers?: string[]) {
  let stdout = '';
  let stderr = '';
  const questions: string[] = [];
  const tty = answers !== undefined;
  const io: CliIo = {
    argv,
    env: { ...f.b.env, BACKE_USER: f.b.handle },
    cwd: f.b.root,
    stdout: (s) => {
      stdout += s;
    },
    stdoutBytes: () => {},
    stderr: (s) => {
      stderr += s;
    },
    readStdin: async () => '',
    isTTY: tty,
    stdinIsTTY: tty,
    runEditor: async () => 0,
    prompt: async (q) => {
      questions.push(q);
      return answers?.shift() ?? '';
    },
  };
  const code = await run(io);
  return { code, stdout, stderr, questions };
}

const read = async (id: string): Promise<Issue> =>
  (await openSnapshot(await f.b.context())).snapshot.issues.get(id)?.data as Issue;

const stuck = (title = 'Stuck') =>
  f.issue({
    title,
    state: 'in_progress',
    assignee: 'bs-w1',
    props: ['backstube.phase=integrate', 'backstube.status=failed'],
  });

const runningRun = (issue: string) =>
  insertRun(f.db, {
    issue_id: issue,
    phase: 'build',
    slot: 'bs-w1',
    harness: 'fake',
    cwd: '/x',
    handle: 'h',
    status: 'running',
    started_at: '2026-12-06T09:00:00.000Z',
    heartbeat_at: '2026-12-06T09:00:00.000Z',
  }).id;

beforeEach(async () => {
  setLocale('en');
  f = await loopFixture({ slots: ['bs-w1'], remote: false });
});
afterEach(() => setLocale('de'));

describe('backe loop doctor --reset', () => {
  test('im Terminal: zeigt die Vorschau, fragt einmal und setzt nach einem Ja zurück', async () => {
    const id = await stuck();
    runningRun(id);

    const r = await backe(['loop', 'doctor', '--reset', id], ['y']);

    expect(r.code).toBe(0);
    expect(r.questions).toHaveLength(1);
    expect(r.questions[0]).toMatch(/^Reset\? /);
    const line = r.stdout.split('\n').find((l) => l.includes(id)) as string;
    expect(line.trim().split(/\s{2,}/)).toEqual([
      id,
      'in_progress → todo',
      'bs-w1',
      'state.db: 1 run, 0 merge jobs, 0 rounds',
    ]);
    expect(r.stdout).toContain('Branch and worktree stay');
    expect(r.stdout).toContain('Reset 1 issue, withdrew 0 orders');
    expect((await read(id)).state).toBe('todo');
  });

  test('ein Nein ändert nichts und sagt das', async () => {
    const id = await stuck();

    const r = await backe(['loop', 'doctor', '--reset', id], ['n']);

    expect(r.code).toBe(0);
    expect(r.stdout).toContain('Nothing changed');
    expect((await read(id)).assignee).toBe('bs-w1');
  });

  test('--yes ohne Terminal, --format json: das Ergebnis als JSON, ohne Frage', async () => {
    const id = await stuck();

    const r = await backe(['loop', 'doctor', '--reset', id, '--yes', '--format', 'json']);

    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({
      applied: true,
      orders: [],
      issues: [
        {
          id,
          from: 'in_progress',
          to: 'todo',
          assignee: 'bs-w1',
          cancelled: [],
          residue: { runs: 0, jobs: 0, failures: 0 },
        },
      ],
    });
    expect((await read(id)).state).toBe('todo');
  });

  test('ohne Terminal und ohne --yes: usage, Exit 2', async () => {
    const id = await stuck();

    const r = await backe(['loop', 'doctor', '--reset', id]);

    expect(r.code).toBe(2);
    expect(r.stderr).toContain('--yes');
    expect((await read(id)).assignee).toBe('bs-w1');
  });

  test('--discard kündigt das Löschen in der Vorschau an', async () => {
    const id = await stuck();

    const r = await backe(['loop', 'doctor', '--reset', id, '--discard'], ['n']);

    expect(r.stdout).toContain('are deleted (--discard)');
    expect(r.stdout).not.toContain('Branch and worktree stay');
  });

  test('nichts zurückzusetzen: sagt das, ohne zu fragen', async () => {
    const id = await f.issue({ title: 'Clean' });

    const r = await backe(['loop', 'doctor', '--reset', id], ['y']);

    expect(r.code).toBe(0);
    expect(r.questions).toEqual([]);
    expect(r.stdout.trim()).toBe('Nothing to reset');
  });

  test('spricht Deutsch unter de', async () => {
    setLocale('de');
    const id = await stuck();

    const r = await backe(['loop', 'doctor', '--reset', id], ['j']);

    expect(r.questions[0]).toMatch(/^Zurücksetzen\? /);
    expect(r.stdout).toContain('1 Issue zurückgesetzt, 0 Aufträge zurückgezogen');
  });
});

describe('backe loop doctor --clear', () => {
  test('nennt Aufträge und lose Reste in der Vorschau und räumt alles ab', async () => {
    const id = await stuck();
    const order = f.order('issue', id);
    const done = await f.issue({ title: 'Merged', state: 'done' });
    runningRun(done);

    const r = await backe(['loop', 'doctor', '--clear'], ['y']);

    expect(r.code).toBe(0);
    expect(r.stdout).toContain(`Withdraw orders: ${order}`);
    expect(r.stdout).toContain('Also closes 1 other open run and drops 0 other open merge jobs');
    expect(r.stdout).toContain('Reset 1 issue, withdrew 1 order');
    expect(listOrders(f.db)[0]?.state).toBe('stopped');
    expect(listRuns(f.db, { status: ['running'] })).toEqual([]);
  });
});

describe('backe loop doctor: Optionen', () => {
  test.each([
    [['--fix', '--clear'], '--fix'],
    [['--fix', '--reset', 'x'], '--fix'],
    [['--discard'], '--discard'],
    [['--yes'], '--yes'],
    [['--reset', 'x', '--clear', '--yes'], '--clear'],
  ])('%j ist usage', async (flags, named) => {
    const r = await backe(['loop', 'doctor', ...flags]);

    expect(r.code).toBe(2);
    expect(r.stderr).toContain(named);
  });

  test('ohne Option stehen die Befunde am Zustand hinter denen der Einrichtung', async () => {
    const id = await stuck();
    runningRun(id);

    const r = await backe(['loop', 'doctor']);

    const ids = r.stdout
      .split('\n')
      .filter((l) => /^(ok|warn|fail) /.test(l))
      .map((l) => l.split(/\s+/)[1]);
    expect(ids.indexOf('loop.state.instance')).toBeGreaterThan(ids.indexOf('loop.config'));
    expect(r.stdout).toMatch(/^warn {2}loop\.state\.runs /m);
    expect(r.stdout).toMatch(/^warn {2}loop\.state\.held /m);
  });
});
