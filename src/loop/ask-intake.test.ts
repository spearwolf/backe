import type { DatabaseSync } from 'node:sqlite';
import { catchErrAsync } from '../../test/helpers/catch.ts';
import { type LoopFixture, loopFixture } from '../../test/helpers/loop.ts';
import type { Issue } from '../core/schemas.ts';
import { git } from '../git/exec.ts';
import { moveIssue } from '../services/issues.ts';
import { openSnapshot } from '../services/read.ts';
import { askOf } from './ask.ts';
import { intakeQuestions } from './ask-intake.ts';
import { LoopConfigSchema } from './config.ts';
import { getRun, insertRun, kvGet } from './db/tables.ts';
import type { EngineDeps } from './execute.ts';
import { readJournal } from './journal.ts';
import type { AskForm, AskQuestion, SpawnSpec } from './runtime/types.ts';

/** Eingang einer Rückfrage (`rueckfragen.md §2.3`): Batch als Slot, `asking_since`, Journal. */

const T1 = '2026-06-01T10:00:00.000Z';
const RUN = 'r-1';

let f: LoopFixture;

beforeEach(async () => {
  // Ohne Remote schreiben Mensch und Rollen in dieselbe Arbeitskopie: kein Sync im Test.
  f = await loopFixture({ slots: ['bs-w1'], remote: false, script: () => ({ kind: 'hang' }) });
});

function deps(over: Partial<EngineDeps> = {}): EngineDeps {
  return f.deps({ now: () => new Date(T1), ...over });
}

/** Ein Issue in Phase `spec`, gehalten von `bs-w1`, mit gestartetem Run `RUN`. */
async function working(
  o: { state?: Issue['state']; status?: string; session?: string; hold?: true } = {},
): Promise<string> {
  const id = await f.issue({
    title: 'Bake',
    assignee: 'bs-w1',
    state: o.state ?? 'in_progress',
    props: [
      'backstube.workflow=task',
      'backstube.phase=spec',
      `backstube.status=${o.status ?? 'running'}`,
      `backstube.session=${o.session ?? RUN}`,
    ],
  });
  if (o.hold) await moveIssue(await f.b.context(), id, { to: 'on_hold' });
  insertRun(f.db, {
    id: RUN,
    issue_id: id,
    phase: 'spec',
    slot: 'bs-w1',
    harness: 'fake',
    cwd: '/tmp',
    handle: 'fake-1',
    status: 'running',
    started_at: T1,
    heartbeat_at: T1,
  });
  return id;
}

const spec = (issue: string): SpawnSpec => ({
  run: RUN,
  issue,
  phase: 'spec',
  slot: 'bs-w1',
  harness: 'fake',
  prompt: '',
  cwd: '/tmp',
  mode: 'scratch',
  addDirs: [],
  env: {},
  mcpServers: [],
  allow: [],
});

const question = (n: number): AskQuestion => ({
  field: `question_${n}`,
  header: `H${n}`,
  question: `Which storage ${n}?`,
  multi: false,
  options: [{ label: 'SQLite' }, { label: 'Postgres', description: 'needs a server' }],
});

const form = (count: number): AskForm => ({
  toolCallId: 't-1',
  questions: Array.from({ length: count }, (_, i) => question(i + 1)),
  context: 'I am at the schema.',
});

async function issues(): Promise<Issue[]> {
  const { snapshot } = await openSnapshot(await f.as('backstube'));
  return [...snapshot.issues.values()].map((s) => s.data);
}

async function read(id: string): Promise<Issue> {
  return (await issues()).find((i) => i.id === id) as Issue;
}

/** Die Fragen des Issues in der Reihenfolge ihrer Formularfelder. */
const asked = async (id: string) =>
  (await issues())
    .filter((i) => i.props?.['backstube.asked_by'] === id)
    .sort((a, b) => fieldOf(a).localeCompare(fieldOf(b)));
const fieldOf = (i: Issue) => askOf(i)?.field ?? '';

const head = async () => {
  const wc = (await f.as('backstube')).backlog.workingCopy;
  return (await git(['log', '-1', '--format=%H %an'], { cwd: wc })).stdout.trim();
};

const journal = () => readJournal(f.db, { limit: 100 }).events.reverse();

/** `f.db`, dessen Statements, die mit `sql` beginnen, schon beim Vorbereiten scheitern. */
function failing(sql: string): DatabaseSync {
  return new Proxy(f.db, {
    get(target, key) {
      if (key === 'prepare') {
        return (text: string) => {
          if (text.startsWith(sql)) throw new Error('disk I/O error');
          return target.prepare(text);
        };
      }
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

describe('intakeQuestions', () => {
  test.each([1, 4])(
    '%i question(s) become decisions of the slot, the issue blocks on them',
    async (count) => {
      const id = await working();

      const result = await intakeQuestions(deps(), spec(id), form(count));

      const questions = await asked(id);
      expect(questions).toHaveLength(count);
      expect(result).toEqual({ questions: questions.map((q) => q.id) });
      // Der offene Aufruf: genau diese Fragen, in Feldreihenfolge (`rueckfragen.md §2.4`).
      expect(JSON.parse(kvGet(f.db, `ask_call:${RUN}`) ?? 'null')).toEqual(result.questions);
      for (const [n, q] of questions.entries()) {
        expect(q).toMatchObject({
          type: 'decision',
          state: 'todo',
          assignee: 'bs-triage',
          title: `Which storage ${n + 1}?`,
          props: { 'backstube.ask': { run: RUN, field: `question_${n + 1}` } },
        });
      }
      expect((await head()).endsWith(' bs-w1')).toBe(true);
      const work = await read(id);
      expect(work.state).toBe('blocked');
      expect([...(work.blocked_by ?? [])].sort()).toEqual(result.questions.toSorted());
      expect(work.props?.['backstube.status']).toBe('asking');
      expect(getRun(f.db, RUN)?.asking_since).toBe(T1);
      const events = journal().filter((e) => e.rule === 'runtime');
      expect(events).toMatchObject([
        { action: 'elicitation', status: 'succeeded', run_id: RUN, issue_id: id, tick: 1 },
      ]);
      expect(JSON.parse(events[0]?.payload_json ?? '')).toEqual({
        tool_call_id: 't-1',
        questions: result.questions,
      });
    },
  );

  test('without triage the questions go to the human', async () => {
    const id = await working();
    const cfg = LoopConfigSchema.parse({ ...f.cfg, triage: null });

    await intakeQuestions(deps({ cfg }), spec(id), form(1));

    expect((await asked(id)).map((q) => q.assignee)).toEqual([f.cfg.human]);
  });

  test('a review phase may ask as well', async () => {
    const id = await working({ state: 'review' });
    await intakeQuestions(deps(), spec(id), form(1));
    expect((await read(id)).state).toBe('blocked');
  });

  test('once the questions are written, a failing asking_since still resolves; the failure is journaled', async () => {
    const id = await working();

    const result = await intakeQuestions(deps({ db: failing('UPDATE runs') }), spec(id), form(2));

    expect(result.questions).toEqual((await asked(id)).map((q) => q.id));
    expect((await read(id)).props?.['backstube.status']).toBe('asking');
    expect(getRun(f.db, RUN)?.asking_since).toBeNull();
    const events = journal();
    expect(events).toMatchObject([
      { rule: 'runtime', action: 'elicitation', status: 'failed', run_id: RUN, issue_id: id },
    ]);
    expect(JSON.parse(events[0]?.payload_json ?? '')).toEqual({
      error: { message: 'disk I/O error' },
    });
  });

  test('a failing journal entry is swallowed: asking_since is set, the intake resolves', async () => {
    const id = await working();

    const result = await intakeQuestions(
      deps({ db: failing('INSERT INTO step_events') }),
      spec(id),
      form(1),
    );

    expect(result.questions).toHaveLength(1);
    expect(getRun(f.db, RUN)?.asking_since).toBe(T1);
    expect(journal()).toEqual([]);
  });

  test.each([
    ['status no longer running', { status: 'done' }],
    ['another run', { session: 'r-other' }],
    ['held by the human', { hold: true }],
  ] as const)('%s → conflict, nothing written', async (_, o) => {
    const id = await working(o);
    const before = await head();

    const err = await catchErrAsync(() => intakeQuestions(deps(), spec(id), form(2)));

    expect(err.code).toBe('conflict');
    expect(await head()).toBe(before);
    expect(await asked(id)).toEqual([]);
    expect(getRun(f.db, RUN)?.asking_since).toBeNull();
    expect(journal()).toEqual([]);
  });
});
