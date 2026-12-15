import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { BackeError } from '../core/errors.ts';
import { LoopConfigSchema } from './config.ts';
import { DEFAULT_ALLOW } from './runtime/allow.ts';
import {
  backeMcpServer,
  defaultBackeCommand,
  mergePortBase,
  portBase,
  projectMcpServers,
  sessionEnv,
  sessionParts,
} from './session.ts';

const cfg = LoopConfigSchema.parse({
  human: 'spw',
  slots: ['bs-w1', 'bs-w2'],
  reviewer: 'bs-review',
  ports: { base: 41000, span: 100 },
  harnesses: {
    plain: { runtime: 'acp', command: ['agent'] },
    listed: { runtime: 'acp', command: ['agent'], allow: ['read'] },
    project: { runtime: 'acp', command: ['agent'], project_mcp: true },
  },
  repos: { webapp: { verify: ['pnpm test'] } },
});

let dir: string;

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'backe-session-')));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function mcpJson(value: unknown): Promise<void> {
  await writeFile(
    join(dir, '.mcp.json'),
    typeof value === 'string' ? value : JSON.stringify(value),
  );
}

/** Ein ausführbares Programm `name` in `<dir>/bin`, für die Suche über den `PATH`. */
async function onPath(name: string): Promise<string> {
  const bin = join(dir, 'bin');
  await mkdir(bin, { recursive: true });
  const file = join(bin, name);
  await writeFile(file, '#!/bin/sh\n');
  await chmod(file, 0o755);
  return file;
}

async function rejection(p: Promise<unknown>): Promise<BackeError> {
  const error = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(BackeError);
  return error as BackeError;
}

describe('portBase', () => {
  test('slots in order, then the reviewer', () => {
    expect(portBase(cfg, 'bs-w1')).toBe(41000);
    expect(portBase(cfg, 'bs-w2')).toBe(41100);
    expect(portBase(cfg, 'bs-review')).toBe(41200);
  });

  test('an identity that is neither slot nor reviewer is a validation error', () => {
    expect(() => portBase(cfg, 'bs-ask')).toThrow(BackeError);
    try {
      portBase(cfg, 'bs-ask');
    } catch (error) {
      expect((error as BackeError).code).toBe('validation');
    }
  });
});

test('sessionEnv sets an absolute BACKE_HOME when given', () => {
  expect(
    sessionEnv({ cfg, slot: 'bs-w1', issue: 'bk-1', phase: 'build', backeHome: '/abs/home' }),
  ).toMatchObject({ BACKE_HOME: '/abs/home', BACKE_USER: 'bs-w1' });
});

test('sessionEnv carries the identity, the loop variables and the port base', () => {
  expect(sessionEnv({ cfg, slot: 'bs-w2', issue: 'bk-1', phase: 'build' })).toEqual({
    BACKE_USER: 'bs-w2',
    BACKE_LOOP: '1',
    BACKE_LOOP_ISSUE: 'bk-1',
    BACKE_LOOP_PHASE: 'build',
    BACKE_LOOP_SLOT: 'bs-w2',
    BACKE_LOOP_PORT_BASE: '41100',
  });
});

test('the triage has no port range: its env carries no port base (backstube.md §2.12)', () => {
  expect(sessionEnv({ cfg, slot: 'bs-triage', issue: 'bk-2', phase: 'triage' })).toEqual({
    BACKE_USER: 'bs-triage',
    BACKE_LOOP: '1',
    BACKE_LOOP_ISSUE: 'bk-2',
    BACKE_LOOP_PHASE: 'triage',
    BACKE_LOOP_SLOT: 'bs-triage',
  });
});

describe('backeMcpServer', () => {
  const backeCommand = ['/usr/bin/node', '--experimental-strip-types', '/opt/backe/main.ts'];

  test('runs backe mcp for the backlog, signed as the slot; BACKE_HOME only when the env sets it', () => {
    const server = backeMcpServer({
      backeCommand,
      backlog: 'acme',
      slot: 'bs-w1',
      env: { BACKE_HOME: 'rel/home' },
      backeHome: '/abs/home',
    });
    expect(server).toEqual({
      name: 'backe',
      command: [...backeCommand, 'mcp', '--backlog', 'acme'],
      env: { BACKE_USER: 'bs-w1', BACKE_HOME: '/abs/home' },
    });
    expect(isAbsolute(server.command[0] as string)).toBe(true);
  });

  test('without BACKE_HOME in the env the server finds the home by itself', () => {
    const server = backeMcpServer({
      backeCommand,
      backlog: 'acme',
      slot: 'bs-review',
      env: { BACKE_HOME: '' },
      backeHome: '/abs/home',
    });
    expect(server.env).toEqual({ BACKE_USER: 'bs-review' });
  });
});

describe('defaultBackeCommand', () => {
  test('node, its safe flags and the absolute script', () => {
    const command = defaultBackeCommand({
      execPath: '/usr/bin/node',
      execArgv: [
        '--experimental-strip-types',
        '--inspect=9229',
        '--inspect-port',
        '9230',
        '--inspect-brk',
        '--debug-port=1',
        '--watch',
        '--import',
        'tsx',
      ],
      argv: ['/usr/bin/node', 'bin/backe.js', 'loop', 'start'],
      cwd: () => '/work',
    });
    expect(command).toEqual([
      '/usr/bin/node',
      '--experimental-strip-types',
      '--import',
      'tsx',
      '/work/bin/backe.js',
    ]);
  });

  test('without a script only node itself', () => {
    expect(
      defaultBackeCommand({ execPath: '/usr/bin/node', execArgv: [], argv: ['/usr/bin/node'] }),
    ).toEqual(['/usr/bin/node']);
  });

  test('without cwd a relative script resolves against the working directory of the process', () => {
    expect(
      defaultBackeCommand({ execPath: '/usr/bin/node', execArgv: [], argv: ['node', 'b.js'] }),
    ).toEqual(['/usr/bin/node', join(process.cwd(), 'b.js')]);
  });

  test('the default reads the running process', () => {
    const [bin, ...rest] = defaultBackeCommand();
    expect(bin).toBe(process.execPath);
    expect(rest.every((arg) => !arg.startsWith('--inspect'))).toBe(true);
    expect(isAbsolute(rest.at(-1) ?? '')).toBe(true);
  });
});

describe('projectMcpServers', () => {
  test('without .mcp.json there are none', async () => {
    expect(await projectMcpServers(dir, {})).toEqual([]);
  });

  test('a file without mcpServers has none', async () => {
    await mcpJson({});
    expect(await projectMcpServers(dir, {})).toEqual([]);
  });

  test('stdio entries with args and env; bare names via PATH, relative ones against cwd', async () => {
    const tool = await onPath('db-tool');
    await mcpJson({
      mcpServers: {
        db: { command: 'db-tool', args: ['--port', '1'], env: { DB: 'x' } },
        local: { type: 'stdio', command: './scripts/mcp.sh' },
        fixed: { command: '/opt/mcp', args: [] },
        missing: { command: 'nowhere-to-be-found' },
      },
    });
    expect(await projectMcpServers(dir, { PATH: `relative:${join(dir, 'bin')}` })).toEqual([
      { name: 'db', command: [tool, '--port', '1'], env: { DB: 'x' } },
      { name: 'local', command: [join(dir, 'scripts/mcp.sh')], env: {} },
      { name: 'fixed', command: ['/opt/mcp'], env: {} },
      { name: 'missing', command: ['nowhere-to-be-found'], env: {} },
    ]);
  });

  test('HTTP and SSE entries and an entry named backe are skipped', async () => {
    await mcpJson({
      mcpServers: {
        web: { type: 'http', url: 'https://example.invalid/mcp', command: '/opt/proxy' },
        stream: { type: 'sse', url: 'https://example.invalid/sse', headers: { a: 'b' } },
        old: { url: 'https://example.invalid/old' },
        backe: { command: '/opt/backe' },
        kept: { command: '/opt/kept' },
      },
    });
    expect(await projectMcpServers(dir, {})).toEqual([
      { name: 'kept', command: ['/opt/kept'], env: {} },
    ]);
  });

  // biome-ignore-start lint/suspicious/noTemplateCurlyInString: `${VAR}` steht hier wörtlich in `.mcp.json`
  test('expands ${VAR} and ${VAR:-default} in command, args and env from the engine env', async () => {
    await mcpJson({
      mcpServers: {
        db: {
          command: '${TOOLS}/db',
          args: ['--key', '${KEY:-none}', 'x${TOOLS}y'],
          env: { T: '${TOKEN}' },
        },
      },
    });
    expect(await projectMcpServers(dir, { TOOLS: '/opt', TOKEN: 't' })).toEqual([
      { name: 'db', command: ['/opt/db', '--key', 'none', 'x/opty'], env: { T: 't' } },
    ]);
  });

  test('a ${VAR} without value and without default is a validation error naming it', async () => {
    await mcpJson({ mcpServers: { db: { command: '/opt/db', env: { T: '${TOKEN}' } } } });
    const error = await rejection(projectMcpServers(dir, {}));
    expect(error.code).toBe('validation');
    expect(error.message).toContain('TOKEN');
  });
  // biome-ignore-end lint/suspicious/noTemplateCurlyInString: `${VAR}` steht hier wörtlich in `.mcp.json`

  test('broken JSON is a validation error naming the file', async () => {
    await mcpJson('{ "mcpServers": ');
    const error = await rejection(projectMcpServers(dir, {}));
    expect(error.code).toBe('validation');
    expect(error.message).toContain(join(dir, '.mcp.json'));
  });

  test('a wrong shape is a validation error', async () => {
    await mcpJson({ mcpServers: { db: { command: 'x', args: 'not-a-list' } } });
    expect((await rejection(projectMcpServers(dir, {}))).code).toBe('validation');
  });

  test('a .mcp.json that is a directory is a read error, not missing', async () => {
    await mkdir(join(dir, '.mcp.json'));
    await expect(projectMcpServers(dir, {})).rejects.toThrow();
  });
});

describe('sessionParts', () => {
  const backe = {
    command: ['/usr/bin/node', '/opt/backe.js'],
    backlog: 'acme',
    env: {},
    backeHome: '/h',
  };
  const base = { cfg, backe, slot: 'bs-w1', issue: 'bk-1', phase: 'build' };

  test('the allow of the harness wins; backe mcp is always the first server', async () => {
    await mcpJson({ mcpServers: { db: { command: '/opt/db' } } });
    const parts = await sessionParts({
      ...base,
      harness: 'listed',
      cwd: dir,
      mode: 'worktree',
    });
    expect(parts.allow).toEqual(['read']);
    expect(parts.mcpServers).toEqual([
      {
        name: 'backe',
        command: ['/usr/bin/node', '/opt/backe.js', 'mcp', '--backlog', 'acme'],
        env: { BACKE_USER: 'bs-w1' },
      },
    ]);
    expect(parts.env.BACKE_LOOP_PORT_BASE).toBe('41000');
    expect(parts.env).not.toHaveProperty('BACKE_HOME');
  });

  test('a harness in mode auto gets the guard as a shell command, others none', async () => {
    const auto = LoopConfigSchema.parse({
      human: 'spw',
      harnesses: { claude: { runtime: 'acp', command: ['agent'], mode: 'auto' } },
    });
    const parts = await sessionParts({
      ...base,
      cfg: auto,
      backe: { ...backe, command: ['/usr/bin/node', "/opt/it's/backe.js"] },
      harness: 'claude',
      cwd: dir,
      mode: 'repo',
      run: 'bs-bk-1-build-1',
    });
    expect(parts.guard).toBe(
      `'/usr/bin/node' '/opt/it'\\''s/backe.js' 'loop' 'guard' '--backlog' 'acme' '--mode' 'repo' '--run' 'bs-bk-1-build-1'`,
    );

    const plain = await sessionParts({
      ...base,
      harness: 'plain',
      cwd: dir,
      mode: 'worktree',
      run: 'bs-bk-1-build-1',
    });
    expect(plain).not.toHaveProperty('guard');
  });

  test('an explicit empty allow allows nothing, without the default', async () => {
    const empty = LoopConfigSchema.parse({
      human: 'spw',
      harnesses: { none: { runtime: 'acp', command: ['agent'], allow: [] } },
      repos: { webapp: { verify: ['pnpm test'] } },
    });
    const parts = await sessionParts({
      ...base,
      cfg: empty,
      harness: 'none',
      cwd: dir,
      mode: 'worktree',
    });
    expect(parts.allow).toEqual([]);
  });

  test('BACKE_HOME of the engine env reaches the session env and backe mcp, absolute', async () => {
    const parts = await sessionParts({
      ...base,
      backe: { ...backe, env: { BACKE_HOME: 'rel' } },
      harness: 'plain',
      cwd: dir,
      mode: 'worktree',
    });
    expect(parts.env.BACKE_HOME).toBe('/h');
    expect(parts.mcpServers[0]?.env.BACKE_HOME).toBe('/h');
  });

  test('without allow everything but the blocklist, in every mode', async () => {
    for (const mode of ['worktree', 'repo', 'scratch'] as const) {
      const parts = await sessionParts({ ...base, harness: 'plain', cwd: dir, mode });
      expect(parts.allow).toEqual(DEFAULT_ALLOW);
    }
  });

  test('project servers follow backe mcp only with project_mcp', async () => {
    await mcpJson({ mcpServers: { db: { command: '/opt/db' } } });
    const parts = await sessionParts({ ...base, harness: 'project', cwd: dir, mode: 'worktree' });
    expect(parts.mcpServers.map((s) => s.name)).toEqual(['backe', 'db']);
  });

  /** Ein Neben-Verzeichnis mit eigener `.mcp.json`. */
  async function side(servers: Record<string, unknown>): Promise<string> {
    const path = join(dir, 'side');
    await mkdir(path);
    await writeFile(join(path, '.mcp.json'), JSON.stringify({ mcpServers: servers }));
    return path;
  }

  test('extra directories bring their stdio servers, after the project servers, each name once', async () => {
    await mcpJson({ mcpServers: { db: { command: '/opt/db' } } });
    const addDirs = [
      await side({ db: { command: '/opt/side-db' }, tool: { command: '/opt/tool' } }),
    ];
    const parts = await sessionParts({
      ...base,
      harness: 'project',
      cwd: dir,
      mode: 'worktree',
      addDirs,
    });
    expect(parts.mcpServers.map((s) => [s.name, s.command[0]])).toEqual([
      ['backe', '/usr/bin/node'],
      ['db', '/opt/db'],
      ['tool', '/opt/tool'],
    ]);
  });

  test('extra directories bring their servers without project_mcp and their CLAUDE.md via the env', async () => {
    const addDirs = [await side({ tool: { command: '/opt/tool' } })];
    const parts = await sessionParts({
      ...base,
      harness: 'plain',
      cwd: dir,
      mode: 'worktree',
      addDirs,
    });
    expect(parts.mcpServers.map((s) => s.name)).toEqual(['backe', 'tool']);
    expect(parts.env.CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD).toBe('1');
    const none = await sessionParts({ ...base, harness: 'plain', cwd: dir, mode: 'worktree' });
    expect(none.env).not.toHaveProperty('CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD');
  });

  test('an unknown harness gets the default allow and no project servers', async () => {
    await mcpJson({ mcpServers: { db: { command: '/opt/db' } } });
    const parts = await sessionParts({ ...base, harness: 'gone', cwd: dir, mode: 'worktree' });
    expect(parts.allow).toEqual(DEFAULT_ALLOW);
    expect(parts.mcpServers.map((s) => s.name)).toEqual(['backe']);
  });
});

describe('mergePortBase', () => {
  const two = LoopConfigSchema.parse({
    human: 'h',
    harness: 'fake',
    harnesses: { fake: { runtime: 'acp', command: ['fake'] } },
    slots: ['a', 'b'],
    repos: { x: {}, y: {} },
  });

  it('puts the merge worktrees behind the reviewer, one range per repo', () => {
    const { base, span } = two.ports;
    expect(mergePortBase(two, 'x')).toBe(base + 3 * span);
    expect(mergePortBase(two, 'y')).toBe(base + 4 * span);
  });

  it('rejects a repo without an entry', () => {
    expect(() => mergePortBase(two, 'z')).toThrow(BackeError);
  });
});
