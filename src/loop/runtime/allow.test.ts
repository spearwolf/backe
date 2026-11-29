import { answer, DENY, decide, defaultAllow, type PermissionView, viewOf } from './allow.ts';

const cwd = '/work/wt';
const addDir = '/work/other';
const input = (allow: readonly string[]) => ({ allow, cwd, addDirs: [addDir] });
const defaults = defaultAllow(['pnpm test']);
const ok = { allow: true } as const;
const no = (reason: 'denylist' | 'not_listed' | 'outside_workdir') => ({ allow: false, reason });

describe('defaultAllow', () => {
  it('liefert die Vorgabe samt verify-Kommandos', () => {
    expect(defaultAllow(['pnpm test'])).toEqual([
      'read',
      'search',
      'edit',
      'think',
      'execute:git *',
      'mcp:backe',
      'execute:pnpm test*',
    ]);
    expect(defaultAllow([])).toHaveLength(6);
  });
  it('DENY enthält die feste Sperrliste', () => {
    expect(DENY).toEqual([
      'execute:git push*',
      'execute:git checkout*',
      'execute:git switch*',
      'execute:sudo *',
    ]);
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
    ['sudo', exec('sudo ls'), no('denylist')],
    ['verify-Kommando mit Argumenten', exec('pnpm test --run src/x'), ok],
    ['rm -rf', exec('rm -rf ~'), no('not_listed')],
    ['execute ohne Kommando', { kind: 'execute', paths: [] }, no('not_listed')],
    ['Muster ist wörtlich, Punkt kein Wildcard', exec('pnpm test.x'), ok],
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
    ['edit ohne Pfade', withPaths('edit'), ok],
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
      { kind: 'other', paths: [], mcp: { server: 'backe', tool: 'Foo' } },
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
