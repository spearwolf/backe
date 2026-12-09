/** `backe backlog migrate` über die gebaute CLI (rueckfragen.md §2.11.6). */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BACKLOG_CONFIG } from '../../src/store/layout.ts';
import { tempDir } from '../helpers/backlog.ts';
import { OPTIONS, v1Backlog } from '../helpers/decisions-v1.ts';
import { revParse } from '../helpers/git.ts';
import { cli } from './cli.ts';

test('backe backlog migrate: --dry-run and the real run, as text and as JSON', async () => {
  const v = await v1Backlog();
  const id = await v.create('spw', {
    title: 'Export?',
    state: 'todo',
    props: { kind: 'decision', 'decision.options': OPTIONS },
  });
  const bare = await v.create('spw', { title: 'Ohne', state: 'todo', props: { kind: 'decision' } });
  const env = { ...v.b.env, BACKE_USER: 'spw', BACKE_LANG: 'en', NO_COLOR: '1' };
  const cwd = await tempDir();
  const before = await revParse(v.b.root, 'HEAD');

  const dry = await cli(['backlog', 'migrate', '--dry-run'], { env, cwd });
  expect([dry.code, dry.stdout, dry.stderr]).toEqual([
    0,
    `would migrate: 1 decisions\n  ${id}\nnot migrated: ${bare} (no valid options)\n`,
    '',
  ]);
  expect(await revParse(v.b.root, 'HEAD')).toBe(before);

  const run = await cli(['backlog', 'migrate', '--json'], { env, cwd });
  expect(run.code).toBe(0);
  const head = await revParse(v.b.root, 'HEAD');
  expect(JSON.parse(run.stdout)).toEqual({
    dry_run: false,
    commit: head,
    warnings: [],
    migrated: [id],
    skipped: [{ id: bare, reason: 'no_options' }],
    dropped_chosen: [],
  });
  const config = JSON.parse(await readFile(join(v.b.root, BACKLOG_CONFIG), 'utf8'));
  expect(config.version).toBe(2);

  const again = await cli(['backlog', 'migrate'], { env, cwd });
  expect([again.code, again.stdout]).toEqual([
    0,
    `migrated: 0 decisions\nnot migrated: ${bare} (no valid options)\n`,
  ]);
});
