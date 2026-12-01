import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tempDir } from '../../test/helpers/backlog.ts';
import { bareRemote } from '../../test/helpers/git.ts';
import { normalizeRepoUrl } from '../core/url.ts';
import { git } from '../git/exec.ts';
import { checkProposal, parseProposalStatus, proposalHold } from './proposal.ts';

const PATH = 'docs/proposals/sessions.md';

describe('parseProposalStatus', () => {
  test.each([
    ['> **Status: Pre-Proposal.** Noch offen.', 'pre-proposal'],
    ['> **Status: Entwurf.** Offen.', 'entwurf'],
    ['> **Status: spezifiziert.** Bindend.', 'spezifiziert'],
    ['> **Status: in Umsetzung.** Gebaut ist …', 'in umsetzung'],
    ['> **Status: IN UMSETZUNG** Gebaut ist …', 'in umsetzung'],
    ['**Status:** gebaut', 'gebaut'],
    ['Status: verworfen, weil …', 'verworfen'],
    ['Status: PRE-PROPOSAL', 'pre-proposal'],
  ])('%s', (line, status) => {
    expect(parseProposalStatus(`# Sessions\n\n${line}\n\n## 1 Ziel\n`)).toBe(status);
  });

  test('without a Status line, with an unknown value or only below the first heading', () => {
    expect(parseProposalStatus('# Sessions\n\nNichts.\n')).toBeUndefined();
    expect(parseProposalStatus('# Sessions\n\n> Status: bald\n')).toBeUndefined();
    expect(parseProposalStatus('# Sessions\n\n> Status: entwurfsreif\n')).toBeUndefined();
    expect(
      parseProposalStatus('# Sessions\n\n## 1 Ziel\n\nStatus: spezifiziert\n'),
    ).toBeUndefined();
  });

  test('the first line with Status: decides', () => {
    expect(parseProposalStatus('Status: entwurf\nStatus: spezifiziert\n')).toBe('entwurf');
  });
});

describe('proposalHold', () => {
  test.each([
    ['spezifiziert', undefined],
    ['in umsetzung', undefined],
    ['pre-proposal', 'proposal_not_specified'],
    ['entwurf', 'proposal_not_specified'],
    ['gebaut', 'proposal_built'],
    ['verworfen', 'proposal_rejected'],
    [undefined, 'proposal_unreadable'],
  ])('status %s', (status, code) => {
    const hold = proposalHold(status, PATH, true);
    expect(hold?.code).toBe(code);
    if (code !== undefined) expect(hold?.detail).toEqual({ path: PATH, status: status ?? '' });
  });

  test('a missing file holds whatever the status', () => {
    expect(proposalHold('spezifiziert', PATH, false)).toMatchObject({ code: 'proposal_missing' });
  });
});

const ID = {
  GIT_AUTHOR_NAME: 'T',
  GIT_AUTHOR_EMAIL: 't@example.invalid',
  GIT_COMMITTER_NAME: 'T',
  GIT_COMMITTER_EMAIL: 't@example.invalid',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
};
const g = (cwd: string, ...args: string[]) => git(args, { cwd, env: ID });

async function put(cwd: string, file: string, content: string, message: string): Promise<void> {
  await mkdir(dirname(join(cwd, file)), { recursive: true });
  await writeFile(join(cwd, file), content);
  await g(cwd, 'add', '-A');
  await g(cwd, 'commit', '-q', '-m', message);
}

const withStatus = (s: string) => `# Sessions\n\n> **Status: ${s}.**\n\n## 1 Ziel\n`;

async function repoWithRemote(status: string) {
  const tmp = await tempDir();
  const clone = join(tmp, 'clone');
  await mkdir(clone);
  await g(clone, 'init', '-q', '-b', 'main');
  await put(clone, PATH, withStatus(status), 'proposal');
  const remote = await bareRemote();
  await g(clone, 'remote', 'add', 'origin', remote);
  await g(clone, 'push', '-q', 'origin', 'main');
  return { tmp, clone, remote, canonical: normalizeRepoUrl(remote) };
}

describe('checkProposal', () => {
  test('reads the remote target branch, not the local one', async () => {
    const { tmp, clone, remote, canonical } = await repoWithRemote('Entwurf');
    const other = join(tmp, 'other');
    await g(tmp, 'clone', '-q', remote, other);
    await put(other, PATH, withStatus('spezifiziert'), 'specify');
    await g(other, 'push', '-q', 'origin', 'main');

    // lokal steht noch der Entwurf
    expect(
      await checkProposal({ clone, canonical, defaultRef: 'main', path: PATH }),
    ).toBeUndefined();

    // und umgekehrt: lokal spezifiziert, auf dem Remote wieder Entwurf
    await put(other, PATH, withStatus('Entwurf'), 'revert');
    await g(other, 'push', '-q', 'origin', 'main');
    await put(clone, PATH, withStatus('spezifiziert'), 'local');
    expect(await checkProposal({ clone, canonical, defaultRef: 'main', path: PATH })).toMatchObject(
      {
        code: 'proposal_not_specified',
        detail: { path: PATH, status: 'entwurf' },
      },
    );
  });

  test('a failing fetch is no hold: the local branch counts', async () => {
    const { clone, canonical } = await repoWithRemote('spezifiziert');
    await g(clone, 'remote', 'set-url', 'origin', join(clone, 'gone.git'));
    // die URL passt nicht mehr zu `canonical`: ohne passenden Remote gilt `refs/heads/main`
    expect(
      await checkProposal({ clone, canonical, defaultRef: 'main', path: PATH }),
    ).toBeUndefined();
    await g(clone, 'remote', 'set-url', 'origin', canonical);
    await g(clone, 'remote', 'set-url', 'origin', `file://${join(clone, 'gone.git')}`);
    expect(
      await checkProposal({
        clone,
        canonical: normalizeRepoUrl(`file://${join(clone, 'gone.git')}`),
        defaultRef: 'main',
        path: PATH,
      }),
    ).toBeUndefined();
  });

  test('without a canonical URL or remote the local branch counts', async () => {
    const { clone } = await repoWithRemote('gebaut');
    expect(await checkProposal({ clone, defaultRef: 'main', path: PATH })).toMatchObject({
      code: 'proposal_built',
    });
  });

  test('a missing file and a missing branch hold as proposal_missing', async () => {
    const { clone } = await repoWithRemote('spezifiziert');
    expect(
      await checkProposal({ clone, defaultRef: 'main', path: 'docs/proposals/none.md' }),
    ).toMatchObject({ code: 'proposal_missing' });
    expect(await checkProposal({ clone, defaultRef: 'nope', path: PATH })).toMatchObject({
      code: 'proposal_missing',
    });
  });

  test('a head without a Status line is unreadable', async () => {
    const { clone } = await repoWithRemote('spezifiziert');
    await put(clone, PATH, '# Sessions\n\nKein Status.\n', 'strip');
    expect(await checkProposal({ clone, defaultRef: 'main', path: PATH })).toMatchObject({
      code: 'proposal_unreadable',
    });
  });
});
