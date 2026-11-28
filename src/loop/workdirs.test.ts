import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tempDir } from '../../test/helpers/backlog.ts';
import type { Issue } from '../core/schemas.ts';
import type { WorkflowDef } from './config.ts';
import { loopPaths } from './paths.ts';
import { scratchWorkdirs } from './workdirs.ts';
import { BUILTIN_WORKFLOWS } from './workflows.ts';

const issue = (extra: Record<string, unknown> = {}): Issue =>
  ({ id: 'bk-1', title: 't', state: 'todo', creator: 'spw', ...extra }) as unknown as Issue;

async function setup() {
  const tmp = await tempDir();
  const paths = loopPaths({ backeHome: tmp } as never, 'acme');
  return { paths, wd: scratchWorkdirs(paths) };
}

const scratchFlow: WorkflowDef = {
  repo: 'none',
  cwd: 'scratch',
  phases: [{ name: 'run', role: 'slot', skills: [] }],
};

test('prepare legt <scratch>/<id> an und liefert zweimal denselben Pfad', async () => {
  const { paths, wd } = await setup();
  const first = await wd.prepare({ issue: issue(), workflow: scratchFlow });
  const second = await wd.prepare({ issue: issue(), workflow: scratchFlow });
  expect(first).toEqual({ cwd: join(paths.scratch, 'bk-1'), addDirs: [] });
  expect(second).toEqual(first);
  expect(existsSync(join(paths.scratch, 'bk-1'))).toBe(true);
});

test('direct (worktree, repo required) wird zum Hold unsupported_mode', async () => {
  const { wd } = await setup();
  expect(await wd.prepare({ issue: issue(), workflow: BUILTIN_WORKFLOWS.direct })).toEqual({
    hold: { code: 'unsupported_mode', detail: { mode: 'worktree' } },
  });
});

test('task mit Repo (Property oder repos) wird zum Hold, ohne Repo fällt es auf scratch', async () => {
  const { paths, wd } = await setup();
  const hold = { hold: { code: 'unsupported_mode', detail: { mode: 'repo' } } };
  expect(
    await wd.prepare({
      issue: issue({ props: { 'backstube.repo': 'x' } }),
      workflow: BUILTIN_WORKFLOWS.task,
    }),
  ).toEqual(hold);
  expect(
    await wd.prepare({ issue: issue({ repos: ['x'] }), workflow: BUILTIN_WORKFLOWS.task }),
  ).toEqual(hold);
  expect(await wd.prepare({ issue: issue(), workflow: BUILTIN_WORKFLOWS.task })).toEqual({
    cwd: join(paths.scratch, 'bk-1'),
    addDirs: [],
  });
});

test('cleanup entfernt das Verzeichnis und verträgt ein fehlendes', async () => {
  const { paths, wd } = await setup();
  await wd.prepare({ issue: issue(), workflow: BUILTIN_WORKFLOWS.task });
  await wd.cleanup('bk-1');
  expect(existsSync(join(paths.scratch, 'bk-1'))).toBe(false);
  await wd.cleanup('bk-1');
});
