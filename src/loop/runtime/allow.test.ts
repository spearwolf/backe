import {
  answer,
  blocked,
  DENY,
  decide,
  defaultAllow,
  type PermissionView,
  viewOf,
} from './allow.ts';
import type { SessionMode } from './types.ts';

const cwd = '/work/wt';
const addDir = '/work/other';
const input = (allow: readonly string[], mode: SessionMode = 'worktree') => ({
  allow,
  cwd,
  addDirs: [addDir],
  mode,
});
const defaults = defaultAllow(['pnpm test'], 'worktree');
const ok = { allow: true } as const;
const no = (reason: 'denylist' | 'not_listed' | 'outside_workdir') => ({ allow: false, reason });

describe('defaultAllow', () => {
  it('liefert die Vorgabe samt verify-Kommandos', () => {
    expect(defaultAllow(['pnpm test'], 'worktree')).toEqual([
      'read',
      'search',
      'edit',
      'think',
      'execute:git *',
      'mcp:backe',
      'execute:pnpm test',
      'execute:pnpm test *',
      'execute:pnpm run test',
      'execute:pnpm run test *',
    ]);
    expect(defaultAllow([], 'worktree')).toHaveLength(6);
  });
  it('erlaubt zu `<pm> run test` die Kurzform `<pm> test` und umgekehrt (npm, pnpm, yarn)', () => {
    const allowed = (verify: string, command: string) =>
      decide(
        { kind: 'execute', command, paths: [] },
        input(defaultAllow([verify], 'worktree'), 'worktree'),
      ).allow;
    expect(allowed('npm run test', 'npm test')).toBe(true);
    expect(allowed('npm run test', 'npm test -- --watch')).toBe(true);
    expect(allowed('pnpm test', 'pnpm run test')).toBe(true);
    expect(allowed('yarn run test', 'yarn test')).toBe(true);
    // `bun test` ist Buns eigener Test-Runner, nicht das Skript `test`.
    expect(allowed('bun run test', 'bun test')).toBe(false);
    expect(allowed('npm run lint', 'npm lint')).toBe(false);
  });
  it('zerlegt Kommandos mit Operatoren in ihre Teile, in Normalform und ohne Dubletten', () => {
    expect(
      defaultAllow(['pnpm lint && pnpm test', 'CI=1  pnpm test', 'pnpm i; make'], 'scratch').slice(
        6,
      ),
    ).toEqual([
      'execute:pnpm lint',
      'execute:pnpm lint *',
      'execute:pnpm test',
      'execute:pnpm test *',
      'execute:pnpm run test',
      'execute:pnpm run test *',
      'execute:pnpm i',
      'execute:pnpm i *',
      'execute:make',
      'execute:make *',
    ]);
  });
  it('im Modus repo nur lesendes git statt git *', () => {
    const repo = defaultAllow([], 'repo');
    expect(repo).not.toContain('execute:git *');
    expect(repo).toEqual(
      expect.arrayContaining([
        'edit',
        'execute:git status*',
        'execute:git diff*',
        'execute:git log*',
        'execute:git show*',
        'execute:git rev-parse*',
        'execute:git ls-files*',
        'execute:git blame*',
      ]),
    );
  });
  it('DENY sperrt Branch-Wechsel und Push, aber weder sudo noch Verzeichnis-Optionen', () => {
    expect(DENY.map((r) => r.program)).not.toContain('sudo');
    expect(DENY.flatMap((r) => r.subcommands ?? [])).toEqual(
      expect.arrayContaining(['push', 'checkout', 'switch']),
    );
    expect(DENY.flatMap((r) => r.options ?? [])).toEqual([]);
  });
});

describe('decide', () => {
  const exec = (command: string): PermissionView => ({ kind: 'execute', command, paths: [] });
  const withPaths = (kind: string, ...paths: string[]): PermissionView => ({ kind, paths });

  it.each<[string, PermissionView, ReturnType<typeof no> | typeof ok]>([
    ['git status', exec('git status'), ok],
    ['git push', exec('git push origin main'), no('denylist')],
    ['git checkout', exec('git checkout main'), no('denylist')],
    ['git switch', exec('git switch x'), no('denylist')],
    ['sudo', exec('sudo ls'), no('not_listed')],
    ['verify-Kommando mit Argumenten', exec('pnpm test --run src/x'), ok],
    ['rm -rf', exec('rm -rf ~'), no('not_listed')],
    ['execute ohne Kommando', { kind: 'execute', paths: [] }, no('not_listed')],
    ['Argumentlos oder mit Leerzeichen, nicht Suffix', exec('pnpm test.x'), no('not_listed')],
    ['Verkettung mit Push', exec('git status && git push'), no('denylist')],
    ['Pipe mit Push', exec('git status | git push'), no('denylist')],
    ['Semikolon mit Push', exec('git status; git push'), no('denylist')],
    ['Oder mit Checkout', exec('git status || git checkout x'), no('denylist')],
    ['Backtick', exec('git status `git push`'), no('denylist')],
    ['Substitution', exec('git log $(git push)'), no('denylist')],
    ['Zeilenumbruch', exec('git status\ngit push'), no('denylist')],
    ['Verkettung harmlos, jedes Segment passt', exec('git status && git diff'), ok],
    ['Verkettung mit nicht gelistetem Segment', exec('git status && rm x'), no('not_listed')],
    ['Pipe mit nicht gelistetem Ziel', exec('git status | grep x'), no('not_listed')],
    ['Semikolon, beide Segmente gelistet', exec('pnpm test; git log'), ok],
    ['Substitution ohne Sperrlisten-Treffer', exec('git log $(rm x)'), no('not_listed')],
    ['Verkettung ohne Muster für das Ganze', exec('ls && rm x'), no('not_listed')],
    ['Leerraum wird getrimmt', exec('  git status  '), ok],
    ['edit unter cwd', withPaths('edit', '/work/wt/src/a.ts'), ok],
    ['edit relativ', withPaths('edit', 'src/a.ts'), ok],
    ['edit in Home', withPaths('edit', '/home/x/.bashrc'), no('outside_workdir')],
    ['edit mit .. heraus', withPaths('edit', '/work/wt/../x/a.ts'), no('outside_workdir')],
    [
      'edit im Nachbarn mit gleichem Präfix',
      withPaths('edit', '/work/wt2/a.ts'),
      no('outside_workdir'),
    ],
    ['edit in addDir', withPaths('edit', '/work/other/a.ts'), no('outside_workdir')],
    ['read in addDir', withPaths('read', '/work/other/a.ts'), ok],
    ['read in cwd selbst', withPaths('read', '/work/wt'), ok],
    ['search außerhalb', withPaths('search', '/etc'), no('outside_workdir')],
    ['ein Pfad draußen genügt', withPaths('edit', '/work/wt/a', '/etc/x'), no('outside_workdir')],
    ['edit ohne Pfade', withPaths('edit'), no('outside_workdir')],
    ['read ohne Pfade', withPaths('read'), ok],
    ['edit mit leerem Pfad', withPaths('edit', ''), no('outside_workdir')],
    ['edit mit Tilde', withPaths('edit', '~/.bashrc'), no('outside_workdir')],
    ['read mit Tilde', withPaths('read', '~/x'), no('outside_workdir')],
    ['pnpm testx nicht über verify', exec('pnpm testx'), no('not_listed')],
    ['pnpm test:e2e nicht über verify', exec('pnpm test:e2e'), no('not_listed')],
    ['pnpm test ohne Argumente', exec('pnpm test'), ok],
    ['einzelnes & mit rm', exec('pnpm test & rm -rf ~'), no('not_listed')],
    ['einzelnes & mit push', exec('git status & git push'), no('denylist')],
    ['Umleitung in Datei', exec('git log > ~/.bashrc'), no('not_listed')],
    ['Anhängen', exec('git log >> x'), no('not_listed')],
    ['Eingabeumleitung', exec('git apply < x'), no('not_listed')],
    ['Prozesssubstitution', exec('git diff <(git push)'), no('denylist')],
    ['Prozesssubstitution harmlos', exec('git diff <(rm x)'), no('not_listed')],
    ['Ausgabe-Prozesssubstitution', exec('git log >(rm x)'), no('not_listed')],
    ['2>&1 bleibt erlaubt', exec('git status 2>&1'), ok],
    ['>/dev/null bleibt erlaubt', exec('git status >/dev/null'), ok],
    ['2>/dev/null bleibt erlaubt', exec('git status 2>/dev/null'), ok],
    ['|& mit push', exec('git status |& git push'), no('denylist')],
    ['doppelte Leerzeichen', exec('git  push origin main'), no('denylist')],
    ['git -c push', exec('git -c x=y push'), no('denylist')],
    ['git --no-pager push', exec('git --no-pager push'), no('denylist')],
    ['git mit Quotes', exec('git "push"'), no('denylist')],
    ['env git push', exec('env git push'), no('denylist')],
    ['VAR=x git push', exec('GIT_DIR=x git push'), no('denylist')],
    ['Pfad zum git', exec('/usr/bin/git push'), no('denylist')],
    ['VAR=x sudo', exec('FOO=1 sudo ls'), no('not_listed')],
    ['--exec-path= vor push', exec('git --exec-path=/x push'), no('denylist')],
    ['git -C', exec('git -C /other status'), ok],
    ['git --git-dir', exec('git --git-dir=/x status'), ok],
    ['git --work-tree getrennt', exec('git --work-tree /x status'), ok],
    ['git update-ref', exec('git update-ref refs/heads/main HEAD'), no('denylist')],
    ['git worktree', exec('git worktree add x'), no('denylist')],
    ['git config schreiben', exec('git config user.name x'), no('denylist')],
    ['git config ohne Argument', exec('git config'), no('denylist')],
    ['git config --get', exec('git config --get user.name'), ok],
    ['git config --list', exec('git config --list'), ok],
    ['git config -l', exec('git config -l'), ok],
    ['git branch auflisten', exec('git branch -a'), ok],
    ['git branch ohne Argumente', exec('git branch'), ok],
    ['git branch -D', exec('git branch -D x'), no('denylist')],
    ['git branch --delete', exec('git branch --delete x'), no('denylist')],
    ['git branch -f', exec('git branch -f main HEAD'), no('denylist')],
    ['git branch gebündelt', exec('git branch -fd x'), no('denylist')],
    ['git branch --move', exec('git branch --move a b'), no('denylist')],
    ['git branch --copy', exec('git branch --copy a b'), no('denylist')],
    ['git branch -c', exec('git branch -c a b'), no('denylist')],
    ['git ohne Subkommando', exec('git'), no('not_listed')],
    ['nur Operatoren', exec(' ; '), no('not_listed')],
    ['GIT_DIR und GIT_WORK_TREE', exec('GIT_DIR=/m/.git GIT_WORK_TREE=/m git commit -am x'), ok],
    ['env GIT_WORK_TREE', exec('env GIT_WORK_TREE=/main git status'), ok],
    ['GIT_CONFIG_COUNT', exec('GIT_CONFIG_COUNT=1 git status'), ok],
    ['GIT_INDEX_FILE', exec('GIT_INDEX_FILE=x git status'), ok],
    ['PATH umbiegen', exec('PATH=/tmp/evil git status'), no('not_listed')],
    ['LD_PRELOAD', exec('LD_PRELOAD=x git status'), no('not_listed')],
    ['NODE_OPTIONS', exec('NODE_OPTIONS=x pnpm test'), no('not_listed')],
    ['harmlose Zuweisung', exec('GIT_EDITOR=true git status'), ok],
    ['CI=1', exec('CI=1 pnpm test'), ok],
    ['Zuweisung ohne Kommando', exec('CI=1'), no('not_listed')],
    ['env mit Option', exec('env -i git push'), no('denylist')],
    ['Alias per -c', exec('git -c alias.p=push p origin main'), ok],
    ['Alias mit Shell', exec("git -c alias.x='!rm -rf ~' x"), ok],
    ['Alias per --config-env', exec('git --config-env=alias.p=V p'), ok],
    ['harmloses -c', exec('git -c color.ui=never status'), ok],
    ['unbekannte globale Option', exec('git --attr-source HEAD status'), ok],
    ['--exec-path ohne Wert', exec('git --exec-path push'), no('denylist')],
    ['--exec-path=', exec('git --exec-path=/x status'), ok],
    ['abgekürzt --del', exec('git branch --del x'), no('denylist')],
    ['abgekürzt --forc', exec('git branch --forc main HEAD'), no('denylist')],
    ['abgekürzt --mov', exec('git branch --mov a b'), no('denylist')],
    ['branch --list', exec('git branch --list'), ok],
    ['Brace-Expansion', exec('git {push,} origin main'), no('not_listed')],
    ['Funktion mit Subshell', exec('git() ( rm -rf ~ ); git status'), no('not_listed')],
    ['symbolic-ref', exec('git symbolic-ref HEAD refs/heads/main'), no('denylist')],
    ['send-pack', exec('git send-pack origin main'), no('denylist')],
    ['config get', exec('git config get user.name'), ok],
    ['worktree list', exec('git worktree list'), ok],
    ['Umleitung mit Leerzeichen', exec('git status > /dev/null'), ok],
    ['1>/dev/null', exec('git status 1>/dev/null'), ok],
    ['&>/dev/null', exec('git status &>/dev/null'), ok],
    ['2> /dev/null', exec('git status 2> /dev/null'), ok],
    ['>/dev/null2', exec('git status >/dev/null2'), no('not_listed')],
    ['2>&1x', exec('git status 2>&1x'), no('not_listed')],
    ['2>&1 mit Pipe', exec('git status 2>&1 | grep x'), no('not_listed')],
    ['Pfeil in Doppelquotes', exec('git commit -m "a -> b"'), ok],
    ['Winkelklammern in Quotes', exec('git log --format="%h <%ae>"'), ok],
    ['Semikolon in Quotes', exec("git commit -m 'a; b && c | d'"), ok],
    ['Zeilenumbruch in Quotes', exec('git commit -m "line1\nline2"'), ok],
    ['Klammern in Quotes', exec('git commit -m "fix (x) {y}"'), ok],
    ['Substitution in Doppelquotes', exec('git commit -m "$(rm x)"'), no('not_listed')],
    ['Backtick in Doppelquotes', exec('git commit -m "`rm x`"'), no('not_listed')],
    ['Push in Substitution in Quotes', exec('git log "$(git push)"'), no('denylist')],
    ['Heredoc', exec('git commit -m "$(cat <<\'EOF\'\nmsg\nEOF\n)"'), no('not_listed')],
    ['offene Quote', exec('git commit -m "abc'), no('not_listed')],
    ['Backslash vor Befehl', exec('g\\it push'), no('denylist')],
    ['Kommentar mit Semikolon', exec('git status #; rm -rf ~'), no('not_listed')],
    ['sudo allein', exec('sudo'), no('not_listed')],
    ['Pfad zu sudo', exec('/usr/bin/sudo ls'), no('not_listed')],
    ['fetch mit Refspec', exec('git fetch . HEAD:main'), no('denylist')],
    ['fetch origin main:main', exec('git fetch origin main:main'), no('denylist')],
    ['pull mit Refspec', exec('git pull origin a:b'), no('denylist')],
    ['fetch ohne Refspec', exec('git fetch origin'), ok],
    ['ANSI-C-Quoting', exec("git $'pu\\x73h' origin main"), no('not_listed')],
    ['Locale-Quoting', exec('git $"push" origin main'), no('denylist')],
    ['Fortsetzung mitten im Wort', exec('git pu\\\nsh origin main'), no('denylist')],
    ['Fortsetzung in Doppelquotes', exec('git "pu\\\nsh" origin main'), no('denylist')],
    ['Fortsetzung mit Einrückung', exec('git commit \\\n  -m x'), ok],
    ['env --chdir', exec('env --chdir=/main git commit -am x'), no('not_listed')],
    ['env -C', exec('env -C/main git commit -am x'), no('not_listed')],
    ['env -C getrennt', exec('env -C /main git commit -am x'), no('not_listed')],
    ['env -u NAME', exec('env -u X git status'), ok],
    ['env -u NAME mit push', exec('env -u X git push'), no('denylist')],
    ['env -i', exec('env -i git status'), ok],
    ['env --ignore-environment', exec('env --ignore-environment git status'), ok],
    ['env -- Zuweisung', exec('env -- CI=1 git status'), ok],
    ['-c include.path', exec('git -c include.path=/tmp/x status'), ok],
    ['-c includeIf', exec('git -c includeIf.gitdir:/x.path=y status'), ok],
    ['-c core.hooksPath', exec('git -c core.hooksPath=/tmp/h commit -m x'), ok],
    ['config list', exec('git config list'), ok],
    ['config --global --get', exec('git config --global --get user.name'), ok],
    ['config --global schreibend', exec('git config --global user.name x'), no('denylist')],
    ['branch --sort mit Wert', exec('git branch --sort -committerdate'), ok],
    ['branch --contains', exec('git branch --contains HEAD'), ok],
    ['branch --sort=wert', exec('git branch --sort=-committerdate'), ok],
    ['Umleitung ohne Leerzeichen', exec('git status>/dev/null'), ok],
    ['Umleitung in Datei ohne Leerzeichen', exec('git status>x'), no('not_listed')],
    ['Zeilenfortsetzung', exec('git status \\\n--short'), ok],
    ['delete nicht gelistet', withPaths('delete', '/work/wt/a'), no('not_listed')],
    ['fetch nicht gelistet', withPaths('fetch'), no('not_listed')],
    ['unbekannte kind', { kind: 'bogus', paths: [] }, no('not_listed')],
    ['think', { kind: 'think', paths: [] }, ok],
    ['mcp backe', { kind: 'other', paths: [], mcp: { server: 'backe', tool: 'issue_get' } }, ok],
    [
      'mcp anderer Server',
      { kind: 'other', paths: [], mcp: { server: 'evil', tool: 'x' } },
      no('not_listed'),
    ],
    ['other ohne mcp', { kind: 'other', paths: [] }, no('not_listed')],
  ])('%s', (_n, view, expected) => {
    expect(decide(view, input(defaults))).toEqual(expected);
  });

  it('delete und move gelten nur unter cwd, wenn gelistet', () => {
    const i = input(['delete', 'move']);
    expect(decide(withPaths('delete', '/work/wt/a'), i)).toEqual(ok);
    expect(decide(withPaths('move', '/work/other/a'), i)).toEqual(no('outside_workdir'));
  });

  it('Regex-Metazeichen im Muster gelten wörtlich', () => {
    const i = input(['execute:a.b *']);
    expect(decide(exec('a.b c'), i)).toEqual(ok);
    expect(decide(exec('axb c'), i)).toEqual(no('not_listed'));
  });

  it('Pipe ist erlaubt, wenn jedes Segment gelistet ist', () => {
    expect(decide(exec('git status | grep x'), input(['execute:git *', 'execute:grep *']))).toEqual(
      ok,
    );
  });

  it('leeres Kommando aus Operatoren ist nicht gelistet', () => {
    expect(decide(exec(';'), input(['execute:*']))).toEqual(no('not_listed'));
  });

  it('die Sperrliste schlägt auch execute:*', () => {
    expect(decide(exec('git push'), input(['execute:*']))).toEqual(no('denylist'));
  });
});

describe('decide: Sperren in jedem Modus', () => {
  const exec = (command: string): PermissionView => ({ kind: 'execute', command, paths: [] });
  const all = input(['execute:*']);

  it.each<[string, string, boolean]>([
    // Stash und Remotes teilt der Worktree mit dem Clone.
    ['git stash', 'git stash', false],
    ['git stash push', 'git stash push -m x', false],
    ['git stash pop', 'git stash pop', false],
    ['git stash list', 'git stash list', true],
    ['git stash show', 'git stash show -p', true],
    ['git remote', 'git remote', true],
    ['git remote -v', 'git remote -v', true],
    ['git remote show', 'git remote show origin', true],
    ['git remote get-url', 'git remote get-url origin', true],
    ['git remote add', 'git remote add x /tmp/x', false],
    ['git remote set-url', 'git remote set-url origin /tmp/x', false],
    ['git remote remove', 'git remote remove origin', false],
    // Subkommandos, die Programme aus ihren Argumenten starten, sperrt nur noch die Umschreibung der Historie.
    ['rebase -x', 'git rebase -x make main', true],
    ['rebase --exec', 'git rebase --exec=make main', true],
    ['rebase gebündelt -ix', 'git rebase -ix make main', true],
    ['rebase ohne exec', 'git rebase main', true],
    ['submodule foreach', 'git submodule foreach make', true],
    ['submodule --quiet foreach', 'git submodule --quiet foreach make', true],
    ['submodule status', 'git submodule status', true],
    ['bisect run', 'git bisect run make', true],
    ['bisect good', 'git bisect good', true],
    ['difftool -x', 'git difftool -x meld', true],
    ['difftool --extcmd', 'git difftool --extcmd=meld', true],
    ['filter-branch', 'git filter-branch --tree-filter x', false],
    ['filter-repo', 'git filter-repo --path x', false],
    // `-c` mit Schlüsseln, die ein Programm starten, geht durch: kein Vertrag hängt daran.
    ['-c core.pager', 'git -c core.pager=sh log', true],
    ['-c core.sshCommand', 'git -c core.sshCommand=x log', true],
    ['-c core.fsmonitor', 'git -c core.fsmonitor=x status', true],
    ['-c core.editor', 'git -c core.editor=x commit', true],
    ['-c sequence.editor', 'git -c sequence.editor=x rebase -i main', true],
    ['-c diff.external', 'git -c diff.external=x diff', true],
    ['-c *.textconv', 'git -c diff.bin.textconv=x diff', true],
    ['-c pager.log', 'git -c pager.log=x log', true],
    ['--config-env core.pager', 'git --config-env=core.pager=P log', true],
    ['-c core.askPass', 'git -c core.askPass=x log', true],
    ['-c filter', 'git -c filter.x.smudge=y status', true],
    ['-c color.ui', 'git -c color.ui=never log', true],
  ])('%s', (_n, command, allowed) => {
    expect(decide(exec(command), all)).toEqual(allowed ? ok : no('denylist'));
  });
});

describe('decide: Modus repo', () => {
  const exec = (command: string): PermissionView => ({ kind: 'execute', command, paths: [] });
  const writes = [
    'commit -m x',
    'add .',
    'reset --hard',
    'restore x',
    'checkout x',
    'switch x',
    'clean -fd',
    'stash list',
    'merge x',
    'rebase main',
    'cherry-pick abc',
    'revert abc',
    'am x.patch',
    'apply x.patch',
    'rm x',
    'mv x y',
    'tag v1',
    'worktree list',
    'pull',
    'fetch',
    'push',
    'branch new',
    'branch -d x',
    'branch -u origin/x',
    'branch --set-upstream-to=origin/x',
  ];

  it.each(writes)('git %s ist im Modus repo gesperrt, auch unter execute:*', (sub) => {
    expect(decide(exec(`git ${sub}`), input(['execute:*'], 'repo'))).toEqual(no('denylist'));
  });

  it.each([
    'commit -m x',
    'add .',
    'reset --hard',
    'rebase main',
    'tag v1',
    'branch new',
    'fetch',
    'stash list',
  ])('git %s bleibt im Modus worktree unter execute:git * erlaubt', (sub) => {
    expect(decide(exec(`git ${sub}`), input(['execute:git *']))).toEqual(ok);
  });

  it.each<[string, string, boolean | 'not_listed']>([
    ['git status', 'git status --short', true],
    ['git diff', 'git diff HEAD', true],
    ['git log', 'git log -1', true],
    ['git show', 'git show HEAD', true],
    ['git rev-parse', 'git rev-parse HEAD', true],
    ['git ls-files', 'git ls-files', true],
    ['git blame', 'git blame x', true],
    ['git grep steht nicht in der Vorgabe', 'git grep x', 'not_listed'],
    ['git commit', 'git commit -m x', false],
    ['git branch listet', 'git branch', 'not_listed'],
  ])('Vorgabe im Modus repo: %s', (_n, command, expected) => {
    const decision = decide(exec(command), input(defaultAllow([], 'repo'), 'repo'));
    expect(decision).toEqual(
      expected === true ? ok : expected === false ? no('denylist') : no('not_listed'),
    );
  });

  it.each([
    'git branch',
    'git branch -a',
    'git branch -vv',
    'git branch --show-current',
    "git branch --list 'feat*'",
    'git branch --contains HEAD',
    'git branch --merged main',
  ])('%s listet und bleibt im Modus repo erlaubt', (command) => {
    expect(decide(exec(command), input(['execute:git *'], 'repo'))).toEqual(ok);
  });

  it('edit bleibt im Modus repo in der Vorgabe', () => {
    const view: PermissionView = { kind: 'edit', paths: ['/work/wt/a.ts'] };
    expect(decide(view, input(defaultAllow([], 'repo'), 'repo'))).toEqual(ok);
  });
});

describe('viewOf', () => {
  it.each<[string, unknown, PermissionView]>([
    [
      'Shell',
      {
        toolCall: {
          kind: 'execute',
          name: 'Bash',
          rawInput: { command: 'ls' },
          locations: [{ path: '/a' }],
        },
      },
      { kind: 'execute', command: 'ls', paths: ['/a'] },
    ],
    [
      'Edit dedupliziert Pfade',
      {
        toolCall: {
          kind: 'edit',
          rawInput: { file_path: '/a', path: '/b' },
          locations: [{ path: '/a' }, {}],
        },
      },
      { kind: 'edit', paths: ['/a', '/b'] },
    ],
    [
      'MCP über _meta',
      {
        toolCall: {
          kind: 'other',
          name: 'mcp__backe__issue_get',
          _meta: { claudeCode: { mcpServer: { name: 'backe' } } },
        },
      },
      { kind: 'other', paths: [], mcp: { server: 'backe', tool: 'issue_get' } },
    ],
    [
      'MCP nur über Namen',
      { toolCall: { kind: 'other', name: 'mcp__backe__issue_get' } },
      { kind: 'other', paths: [], mcp: { server: 'backe', tool: 'issue_get' } },
    ],
    [
      'MCP _meta ohne passenden Namen',
      {
        toolCall: {
          kind: 'other',
          name: 'Foo',
          _meta: { claudeCode: { mcpServer: { name: 'backe' } } },
        },
      },
      { kind: 'other', paths: [] },
    ],
    [
      'MCP Meta und Name widersprechen sich',
      {
        toolCall: {
          kind: 'other',
          name: 'mcp__evil__x',
          _meta: { claudeCode: { mcpServer: { name: 'backe' } } },
        },
      },
      { kind: 'other', paths: [] },
    ],
    [
      'MCP-Name bei anderer kind wird ignoriert',
      { toolCall: { kind: 'execute', name: 'mcp__backe__x' } },
      { kind: 'execute', paths: [] },
    ],
    [
      'leere Pfade zählen nicht',
      { toolCall: { kind: 'edit', rawInput: { file_path: '' }, locations: [{ path: '' }] } },
      { kind: 'edit', paths: [] },
    ],
    ['fehlende kind', { toolCall: {} }, { kind: 'other', paths: [] }],
    ['kein Objekt', 'x', { kind: 'other', paths: [] }],
    ['null', null, { kind: 'other', paths: [] }],
    ['ohne toolCall', {}, { kind: 'other', paths: [] }],
    [
      'locations kein Array',
      { toolCall: { kind: 'read', locations: 3, rawInput: 'x' } },
      { kind: 'read', paths: [] },
    ],
  ])('%s', (_n, params, expected) => {
    expect(viewOf(params)).toEqual(expected);
  });

  it('malformed Params werden abgelehnt', () => {
    expect(decide(viewOf(undefined), input(defaults))).toEqual(no('not_listed'));
  });

  it('MCP-Aufruf mit kind other wird über den Server erlaubt', () => {
    const v = viewOf({ toolCall: { kind: 'other', name: 'mcp__backe__batch' } });
    expect(decide(v, input(defaults))).toEqual(ok);
  });
});

describe('answer', () => {
  const options = [
    { optionId: 'a', kind: 'allow_always' },
    { optionId: 'b', kind: 'allow_once' },
    { optionId: 'c', kind: 'reject_always' },
    { optionId: 'd', kind: 'reject_once' },
  ];
  it('wählt allow_once bzw. reject_once', () => {
    expect(answer(options, true)).toEqual({ outcome: { outcome: 'selected', optionId: 'b' } });
    expect(answer(options, false)).toEqual({ outcome: { outcome: 'selected', optionId: 'd' } });
  });
  it('cancelled ohne passende Option, nie *_always', () => {
    const noAlways = options.filter((o) => o.kind.endsWith('_always'));
    expect(answer(noAlways, true)).toEqual({ outcome: { outcome: 'cancelled' } });
    expect(answer(noAlways, false)).toEqual({
      outcome: { outcome: 'cancelled' },
    });
    expect(answer([], true)).toEqual({ outcome: { outcome: 'cancelled' } });
  });
});

describe('blocked: the fixed blocklist alone (backstube.md §2.11.2, blocklist as a hook)', () => {
  test('names the part of a command the blocklist bars', () => {
    expect(blocked('pnpm test && git push origin main', 'worktree')).toBe('git push origin main');
  });

  test('lets through what only the allowlist would reject', () => {
    for (const command of [
      'pnpm run build',
      'grep -n "Error" /tmp/verify.log > out.txt',
      'rm coverage/integrate-node.json',
      'ls $(pwd)',
    ]) {
      expect(blocked(command, 'worktree')).toBeUndefined();
    }
  });

  test('sees a barred command inside a substitution', () => {
    expect(blocked('echo $(git checkout main)', 'worktree')).toBe('git checkout main');
  });

  test('lets through what only guarded against working around the blocklist', () => {
    for (const command of [
      'GIT_DIR=/elsewhere git status',
      'git -C /elsewhere status',
      'git -c alias.p=push p',
      'git rebase -x make main',
      'sudo ls',
    ]) {
      expect(blocked(command, 'worktree')).toBeUndefined();
    }
  });

  test('in mode repo also bars git that writes', () => {
    expect(blocked('git commit -m x', 'worktree')).toBeUndefined();
    expect(blocked('git commit -m x', 'repo')).toBe('git commit -m x');
  });
});
