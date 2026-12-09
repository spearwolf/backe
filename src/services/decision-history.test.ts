import { OPTIONS, type V1Backlog, v1Backlog } from '../../test/helpers/decisions-v1.ts';
import { rawCommit, revParse, testKey } from '../../test/helpers/git.ts';
import { git } from '../git/exec.ts';
import { issueFile } from '../store/layout.ts';
import { findDoneCommit } from './decision-history.ts';

let v: V1Backlog;

beforeEach(async () => {
  v = await v1Backlog();
});

const PROPS = { kind: 'decision', 'decision.options': OPTIONS };

/** Commit-Zeit von `rev` als UTC `YYYY-MM-DDTHH:MM:SSZ`. */
async function timeOf(rev: string): Promise<string> {
  const { stdout } = await git(['log', '-1', '--format=%ct', rev], { cwd: v.b.root });
  return new Date(Number(stdout.trim()) * 1000).toISOString().replace('.000Z', 'Z');
}

test('after a reopen the younger answer wins; actor is the signer, reason the comment text', async () => {
  const id = await v.create('spw', { title: 'Export?', props: PROPS });
  await v.answer('spw', id, { choice: 'a', reason: 'Erst flach.' });
  await v.write('spw', { op: 'issue.reopen', id, from: 'done', reason: 'Neu denken' });
  await v.answer('bob', id, {
    choice: 'b',
    reason: 'Der Report braucht beides.\n\nZweiter Absatz.',
  });
  const head = await revParse(v.b.root, 'HEAD');

  const found = await findDoneCommit(v.b.root, head, issueFile(id));

  expect(found).toEqual({
    commit: head,
    actor: 'bob',
    at: await timeOf(head),
    chosen: 'b',
    options: OPTIONS,
    reason: 'Der Report braucht beides.\n\nZweiter Absatz.',
  });
});

test('an answer without reason has none; an open issue has no done commit', async () => {
  const id = await v.create('spw', { title: 'Export?', props: PROPS });
  const open = await v.create('spw', { title: 'Offen', props: PROPS });
  await v.answer('spw', id, { own: 'Gar nicht' });
  const head = await revParse(v.b.root, 'HEAD');

  expect(await findDoneCommit(v.b.root, head, issueFile(id))).toEqual({
    commit: head,
    actor: 'spw',
    at: await timeOf(head),
    chosen: 'Gar nicht',
    options: OPTIONS,
  });
  expect(await findDoneCommit(v.b.root, head, issueFile(open))).toBeUndefined();
});

test('a done commit signed by no user proves nothing', async () => {
  const id = await v.create('spw', { title: 'Export?', props: PROPS });
  await v.answer('spw', id, { choice: 'a' });
  const file = issueFile(id);
  const done = await git(['show', `HEAD:${file}`], { cwd: v.b.root });
  await v.write('spw', { op: 'issue.reopen', id, from: 'done' });
  const forged = await rawCommit(v.b.root, {
    files: { [file]: done.stdout },
    key: await testKey('mallory'),
    actor: 'bob',
    op: 'manual',
  });

  expect(await findDoneCommit(v.b.root, forged, file)).toBeUndefined();
});
