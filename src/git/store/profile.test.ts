import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tempDir } from '../../../test/helpers/backlog.ts';
import { git } from '../exec.ts';
import { openRepo, parseConfig } from './profile.ts';

const IDENT = ['-c', 'user.name=t', '-c', 'user.email=t@example.test'];

async function init(...args: string[]): Promise<string> {
  const dir = await tempDir();
  await git(['init', '-q', '-b', 'main', ...args, dir], { cwd: dir });
  return dir;
}

async function revParse(wc: string, ...what: string[]): Promise<string> {
  return (await git(['rev-parse', '--path-format=absolute', ...what], { cwd: wc })).stdout.trim();
}

/** Profil, wie es die git-CLI für `wc` sieht. */
async function cliProfile(wc: string) {
  const objectFormat = (
    await git(['rev-parse', '--show-object-format'], { cwd: wc })
  ).stdout.trim();
  return {
    gitDir: await revParse(wc, '--git-dir'),
    commonDir: await revParse(wc, '--git-common-dir'),
    objectFormat,
    objectsDir: await revParse(wc, '--git-path', 'objects'),
  };
}

async function config(wc: string, ...args: string[]): Promise<void> {
  await git(['config', ...args], { cwd: wc });
}

describe('openRepo', () => {
  test('matches the CLI for SHA-1, SHA-256 and bare repos', async () => {
    for (const args of [[], ['--object-format=sha256'], ['--bare']]) {
      const wc = await init(...args);
      expect(openRepo(wc)).toEqual(await cliProfile(wc));
    }
  });

  test('a linked worktree has its own gitDir and the main repo as commonDir', async () => {
    const wc = await init();
    await git([...IDENT, 'commit', '-q', '--allow-empty', '-m', 'c'], { cwd: wc });
    const linked = join(await tempDir(), 'linked');
    await git(['worktree', 'add', '-q', linked], { cwd: wc });
    const profile = openRepo(linked);
    expect(profile?.gitDir).toBe(await revParse(linked, '--git-dir'));
    expect(profile?.commonDir).toBe(await revParse(linked, '--git-common-dir'));
    expect(profile?.objectsDir).toBe(join(wc, '.git', 'objects'));
  });

  test('repository format version 1 with known extensions is servable', async () => {
    const wc = await init();
    await config(wc, 'core.repositoryformatversion', '1');
    await config(wc, 'extensions.worktreeConfig', 'true');
    await config(wc, 'extensions.refStorage', 'files');
    expect(openRepo(wc)?.objectFormat).toBe('sha1');
  });

  test('unservable repos give undefined', async () => {
    const reftable = await init('--ref-format=reftable');
    expect(openRepo(reftable)).toBeUndefined();

    const partial = await init();
    await config(partial, 'core.repositoryformatversion', '1');
    await config(partial, 'extensions.partialClone', 'origin');
    expect(openRepo(partial)).toBeUndefined();

    const promisor = await init();
    await config(promisor, 'remote.origin.promisor', 'true');
    expect(openRepo(promisor)).toBeUndefined();

    const shallow = await init();
    await writeFile(join(shallow, '.git', 'shallow'), `${'1'.repeat(40)}\n`);
    expect(openRepo(shallow)).toBeUndefined();

    const include = await init();
    await config(include, 'include.path', '/dev/null');
    expect(openRepo(include)).toBeUndefined();

    const includeIf = await init();
    await config(includeIf, 'includeIf.gitdir:/x/.path', '/dev/null');
    expect(openRepo(includeIf)).toBeUndefined();
  });

  test('unknown versions, extensions and broken configs give undefined', async () => {
    const cases: string[] = [
      '[core]\n\trepositoryformatversion = 2\n',
      '[core]\n\trepositoryformatversion = x\n',
      '[core]\n\trepositoryformatversion\n',
      '[core]\n\trepositoryformatversion = 1\n[extensions]\n\tobjectformat = sha3\n',
      '[core]\n\trepositoryformatversion = 1\n[extensions]\n\tnoop = true\n',
      '[core]\n\trepositoryformatversion = 0\n[extensions]\n\tobjectformat = sha256\n',
      '[core\n',
    ];
    for (const text of cases) {
      const wc = await init();
      await writeFile(join(wc, '.git', 'config'), text);
      expect(openRepo(wc), text).toBeUndefined();
    }
  });

  test('a promisor explicitly switched off and version 0 with worktreeConfig are servable', async () => {
    const wc = await init();
    await writeFile(
      join(wc, '.git', 'config'),
      '[remote "origin"]\n\tpromisor = false\n[extensions]\n\tworktreeConfig = true\n',
    );
    expect(openRepo(wc)?.objectFormat).toBe('sha1');
  });

  test('no repo, a broken .git file and a missing config give undefined', async () => {
    const empty = await tempDir();
    expect(openRepo(empty)).toBeUndefined();

    const broken = await tempDir();
    await writeFile(join(broken, '.git'), 'nonsense\n');
    expect(openRepo(broken)).toBeUndefined();

    const noConfig = await tempDir();
    await mkdir(join(noConfig, '.git'));
    await writeFile(join(noConfig, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    expect(openRepo(noConfig)).toBeUndefined();
  });

  test('read errors other than a missing file propagate', async () => {
    const wc = await init();
    await mkdir(join(wc, 'x'));
    // Ein `.git`, das auf ein Verzeichnis ohne Leserechte zeigt, ist kein fehlendes Repo.
    await writeFile(join(wc, 'x', '.git'), `gitdir: ${join(wc, '.git')}\n`);
    const { chmod } = await import('node:fs/promises');
    await chmod(join(wc, '.git', 'config'), 0o000);
    try {
      if (process.getuid?.() === 0) return;
      expect(() => openRepo(join(wc, 'x'))).toThrow(/EACCES/);
    } finally {
      await chmod(join(wc, '.git', 'config'), 0o644);
    }
  });
});

describe('parseConfig', () => {
  test('sections, subsections, case and values', () => {
    expect(
      parseConfig(
        [
          '# Kommentar',
          '; auch einer',
          '[Core]',
          '\tBare = false',
          '\tflag',
          '[remote "Origin"] url = "a b"  ; Kommentar',
          '[branch.Main]',
          '  merge=refs/heads/main#x',
          '[x "a\\"b\\\\c\\d"]',
          '  v = " lead"  trail  ',
          '  e = \\t\\n\\b\\\\\\"',
          '  cont = a\\',
          'b',
          '  q = "#;"',
          '',
        ].join('\r\n'),
      ),
    ).toEqual([
      { section: 'core', subsection: undefined, key: 'bare', value: 'false' },
      { section: 'core', subsection: undefined, key: 'flag', value: undefined },
      { section: 'remote', subsection: 'Origin', key: 'url', value: 'a b' },
      { section: 'branch', subsection: 'main', key: 'merge', value: 'refs/heads/main' },
      { section: 'x', subsection: 'a"b\\cd', key: 'v', value: ' lead  trail' },
      { section: 'x', subsection: 'a"b\\cd', key: 'e', value: '\t\n\b\\"' },
      { section: 'x', subsection: 'a"b\\cd', key: 'cont', value: 'ab' },
      { section: 'x', subsection: 'a"b\\cd', key: 'q', value: '#;' },
    ]);
  });

  test('a byte order mark, an empty value and a value at the end of the file', () => {
    expect(parseConfig('\uFEFF[a]\nk =\nl = v')).toEqual([
      { section: 'a', subsection: undefined, key: 'k', value: '' },
      { section: 'a', subsection: undefined, key: 'l', value: 'v' },
    ]);
  });

  test('syntax errors git also reports give undefined', () => {
    for (const text of [
      'k = v\n',
      '[]\n',
      '[a b]\n',
      '[a "b\n',
      '[a "b\\\n"]\n',
      '[a "b"x\n',
      '[a]\n1k = v\n',
      '[a]\nk ; c\n',
      '[a]\nk = "open\n',
      '[a]\nk = \\x\n',
    ]) {
      expect(parseConfig(text), text).toBeUndefined();
    }
  });

  test('agrees with git config --list on what it accepts', async () => {
    const dir = await tempDir();
    const file = join(dir, 'config');
    const text = [
      '[Core]',
      '\tBare = false',
      '[remote "Origin"] url = "a b"  ; c',
      '[x "a\\"b"]',
      '  v = " lead"  trail  ',
      '  cont = a\\',
      'b',
      '  flag',
      '',
    ].join('\n');
    await writeFile(file, text);
    const listed = (await git(['config', '--file', file, '--list', '-z'], { cwd: dir })).stdout
      .split('\0')
      .filter((line) => line !== '');
    const ours = (parseConfig(text) ?? []).map(
      ({ section, subsection, key, value }) =>
        `${[section, subsection, key].filter((p) => p !== undefined).join('.')}${value === undefined ? '' : `\n${value}`}`,
    );
    expect(ours).toEqual(listed);
  });
});
