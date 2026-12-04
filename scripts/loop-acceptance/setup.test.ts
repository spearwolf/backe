import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { CLI } from '../../test/e2e/cli.ts';
import { setupSandbox } from './setup.ts';

let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'backe-acceptance-'));
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

const backe = (env: Record<string, string>, args: string[]) =>
  execFileSync(process.execPath, [CLI, ...args, '--format', 'json'], {
    cwd: dir,
    env: { ...process.env, ...env, BACKE_LANG: 'en' },
    encoding: 'utf8',
  });

test('the sandbox holds the sprint of backstube.md §5, keeps BACKE_HOME inside its directory and never signs commits', async () => {
  const sandbox = await setupSandbox(join(dir, 'sb'));

  for (const value of Object.values(sandbox.env)) {
    expect(relative(dir, value).startsWith('..')).toBe(false);
  }
  const { issues } = JSON.parse(
    backe(sandbox.env, ['issue', 'list', '--sprint', 'abnahme', '-A', '-B', 'abnahme']),
  );
  const byId = new Map(issues.map((i: { id: string }) => [i.id, i]));
  // In Anlage-Reihenfolge, also nach Rang (`first` vor `repeat`, `overlapA` vor `conflict`).
  expect(issues.map((i: { id: string }) => i.id)).toEqual(Object.values(sandbox.issues));
  const props = (role: keyof typeof sandbox.issues) =>
    (byId.get(sandbox.issues[role]) as { props?: Record<string, unknown> }).props ?? {};
  expect(props('proposal')['backstube.proposal']).toBe('docs/proposals/orders.md');
  expect(props('draft')['backstube.proposal']).toBe('docs/proposals/loyalty.md');
  const dependent = byId.get(sandbox.issues.dependent) as { depends_on?: string[] };
  expect(dependent.depends_on).toEqual([sandbox.issues.first]);

  const heads = execFileSync(
    'git',
    ['ls-remote', join(dir, 'sb', 'remotes', 'bakery.git'), 'main'],
    {
      encoding: 'utf8',
    },
  );
  expect(heads).toMatch(/^[0-9a-f]{40}\trefs\/heads\/main/);
  // Worker-Commits in Worktrees der Bakery folgen dieser Config, nicht der Signatur des Menschen.
  const signs = (key: string) =>
    execFileSync('git', ['config', key], { cwd: sandbox.bakery, encoding: 'utf8' }).trim();
  expect([signs('commit.gpgsign'), signs('tag.gpgsign')]).toEqual(['false', 'false']);

  // Das notify-send der Sandbox protokolliert und scheitert nie; ohne Session-Bus zeigt ein echtes
  // notify-send während der Tests nichts an.
  execFileSync(join(sandbox.bin, 'notify-send'), ['Backstube', 'ab-1 hängt'], {
    env: {
      ...process.env,
      BACKE_LOOP_EVENT: 'stuck',
      PATH: '/usr/bin:/bin',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/nonexistent',
    },
    stdio: 'pipe',
  });
  const log = readFileSync(join(dir, 'sb', 'notices.log'), 'utf8');
  expect(log).toContain('stuck');
  expect(log).toContain('ab-1 hängt');

  const preview = backe(sandbox.env, ['loop', 'start', 'abnahme', '--dry-run', '-B', 'abnahme']);
  expect(preview).toContain(sandbox.issues.draft);
  expect(preview).toContain('superpowers');
}, 120_000);
