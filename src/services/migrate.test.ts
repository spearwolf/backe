/**
 * Clones einer älteren Installation (backe.md §2.16.1): je Identität ein verwalteter Clone unter
 * `<BACKE_HOME>/backlogs/acme/<handle>`, ohne Remote dazu ein lokaler Hub. Der erste Zugriff führt
 * sie verlustfrei in die eine Arbeitskopie des Hosts über.
 */
import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tempDir } from '../../test/helpers/backlog.ts';
import { catchErrAsync } from '../../test/helpers/catch.ts';
import { writeOp } from '../../test/helpers/context.ts';
import {
  logTrailers,
  otherHost,
  revParse,
  statusShort,
  type TestBacklog,
  type TestHost,
  type TestKey,
  testBacklog,
  testKey,
} from '../../test/helpers/git.ts';
import { managedClonePath, managedDir, setIdentity } from '../context/registry.ts';
import { resolveContext } from '../context/resolve.ts';
import type { Env } from '../core/env.ts';
import { git } from '../git/exec.ts';
import { writeLocalState } from '../git/local-state.ts';
import { exists } from '../store/files.ts';
import { issueFile } from '../store/layout.ts';
import { hubPath } from './migrate.ts';
import { syncNow } from './sync.ts';
import { verifyRange } from './verify.ts';
import { addBacklog, ensureWorkingCopy } from './working-copy.ts';
import { executeWrite } from './write.ts';

let b: TestBacklog;
let claude: TestKey;

/** spw legt den Agent claude-1 an; mit Remote wird gepusht. */
async function withClaude(backlog: TestBacklog): Promise<void> {
  claude = await testKey('claude-1');
  await executeWrite(await backlog.context(), {
    kind: 'op',
    op: {
      op: 'user.add',
      handle: 'claude-1',
      name: 'Claude',
      kind: 'agent',
      operator: 'spw',
      keys: [claude.line],
    },
  });
  if (backlog.remote !== undefined) {
    await git(['push', '-q', 'origin', 'main'], { cwd: backlog.root });
  }
}

/** Ein Host mit spw und claude-1, auf dem noch keine Arbeitskopie liegt. */
async function freshHost(): Promise<TestHost> {
  const host = await otherHost(b, 'spw', b.key.priv);
  await setIdentity(host.homes, 'acme', 'claude-1', claude.priv);
  return host;
}

/**
 * Clones der älteren Art für `handles` unter dem verwalteten Verzeichnis von `backeHome`: Kopien von
 * `source` samt lokalem Zustand, wie sie `backe` je Identität angelegt hatte.
 */
async function legacyClones(
  backeHome: string,
  source: string,
  handles: string[],
): Promise<string[]> {
  const dir = join(backeHome, 'backlogs', 'acme');
  await mkdir(dir, { recursive: true });
  const out: string[] = [];
  for (const handle of handles) {
    await cp(source, join(dir, handle), { recursive: true });
    out.push(join(dir, handle));
  }
  return out;
}

/** Ein Write als `as` direkt in den Clone `wc`, ohne Zusammenführung. */
async function writeIn(wc: string, env: Env, as: string, title: string): Promise<string> {
  return writeOp(await resolveContext({ cwd: wc, env, flags: { as } }), {
    op: 'issue.create',
    title,
  });
}

const titleOf = async (wc: string, id: string) =>
  (await git(['show', `HEAD:${issueFile(id)}`], { cwd: wc })).stdout.match(/title: (.*)/)?.[1];

describe('older managed clones per identity', () => {
  let host: TestHost;
  let template: string;

  beforeEach(async () => {
    b = await testBacklog({ remote: true });
    await withClaude(b);
    host = await freshHost();
    // Eine heutige Arbeitskopie als Vorlage, danach weggeräumt: Der Host hat nur die alten Clones.
    template = join(await tempDir(), 'template');
    const { root } = await ensureWorkingCopy(await host.context());
    await cp(root, template, { recursive: true });
    await rm(managedDir(host.homes, 'acme'), { recursive: true });
  });

  test('their unpushed commits end up in the one working copy, each signed by its author', async () => {
    const [claudeOld, spwOld] = await legacyClones(host.homes.backeHome, template, [
      'claude-1',
      'spw',
    ]);
    const fromClaude = await writeIn(claudeOld as string, host.env, 'claude-1', 'von claude');
    const fromSpw = await writeIn(spwOld as string, host.env, 'spw', 'von spw');
    // Inzwischen schreibt ein anderer Host auf den Remote.
    const foreign = await writeOp(await b.context(), { op: 'issue.create', title: 'fremd' });
    await git(['push', '-q', 'origin', 'main'], { cwd: b.root });

    const ctx = await host.context();
    const { root } = await ensureWorkingCopy(ctx);

    expect(root).toBe(managedClonePath(host.homes, 'acme'));
    expect(await exists(claudeOld as string)).toBe(false);
    expect(await exists(spwOld as string)).toBe(false);
    expect(await titleOf(root, fromClaude)).toBe('von claude');
    expect(await titleOf(root, fromSpw)).toBe('von spw');
    expect((await logTrailers(root)).slice(0, 2).map((c) => c.actor)).toEqual(['spw', 'claude-1']);
    expect((await verifyRange(root)).invalid).toEqual([]);
    expect(await statusShort(root)).toEqual([]);

    // Der nächste Sync bringt beide auf den Remote, über den fremden Commit.
    const r = await syncNow(ctx, { sleep: async () => {}, spawn: () => {} });
    expect(r).toMatchObject({ replayed: 2, conflicts: [] });
    const remote = b.remote as string;
    expect(await revParse(remote, 'main')).toBe(await revParse(root, 'HEAD'));
    for (const [id, title] of [
      [fromClaude, 'von claude'],
      [fromSpw, 'von spw'],
      [foreign, 'fremd'],
    ] as const) {
      expect(await titleOf(root, id)).toBe(title);
    }
    expect((await verifyRange(root)).invalid).toEqual([]);
  });

  test('a clone with hand edits stays untouched and the error names it', async () => {
    const [claudeOld, spwOld] = await legacyClones(host.homes.backeHome, template, [
      'claude-1',
      'spw',
    ]);
    const fromSpw = await writeIn(spwOld as string, host.env, 'spw', 'von spw');
    const head = await revParse(spwOld as string, 'HEAD');
    await writeFile(join(spwOld as string, 'notes.md'), 'von Hand\n');

    const err = await catchErrAsync(async () => ensureWorkingCopy(await host.context()));

    expect(err.code).toBe('conflict');
    expect(err.message).toContain(spwOld);
    expect(err.hint).toContain(`backe --backlog ${spwOld} sync`);
    expect(await revParse(spwOld as string, 'HEAD')).toBe(head);
    expect(await titleOf(spwOld as string, fromSpw)).toBe('von spw');
    expect(await exists(join(spwOld as string, 'notes.md'))).toBe(true);
    // Der erste Clone ist schon die Arbeitskopie des Hosts.
    expect(await exists(claudeOld as string)).toBe(false);
    expect(await exists(managedClonePath(host.homes, 'acme'))).toBe(true);
  });

  test('a bound clone of the user takes them in and is never removed', async () => {
    const mine = join(await tempDir(), 'mine');
    await cp(template, mine, { recursive: true });
    await addBacklog({ homes: host.homes, env: host.env, name: 'acme', path: mine });
    const [claudeOld] = await legacyClones(host.homes.backeHome, template, ['claude-1']);
    const fromClaude = await writeIn(claudeOld as string, host.env, 'claude-1', 'von claude');

    const { root } = await ensureWorkingCopy(await host.context());

    expect(await exists(join(mine, '.backe'))).toBe(true);
    expect(await revParse(root, 'HEAD')).toBe(await revParse(mine, 'HEAD'));
    expect(await titleOf(mine, fromClaude)).toBe('von claude');
    expect(await exists(claudeOld as string)).toBe(false);
    expect((await verifyRange(mine)).invalid).toEqual([]);
  });
});

test('a local hub of a backlog without remote is retired once the working copy holds it', async () => {
  b = await testBacklog();
  await withClaude(b);
  await setIdentity(b.homes, 'acme', 'claude-1', claude.priv);
  // Die ältere Installation: ein Hub als Remote aller Clones, der Clone von claude-1 daneben.
  const hub = hubPath(b.homes, 'acme');
  await git(['init', '-q', '--bare', '-b', 'main', hub], { cwd: b.root });
  await git(['remote', 'add', 'origin', hub], { cwd: b.root });
  await git(['push', '-q', '-u', 'origin', 'main'], { cwd: b.root });
  await writeLocalState(b.root, 'upstream', await revParse(b.root, 'HEAD'));
  const [claudeOld] = await legacyClones(b.homes.backeHome, b.root, ['claude-1']);
  const fromClaude = await writeIn(claudeOld as string, b.env, 'claude-1', 'von claude');

  const { root } = await ensureWorkingCopy(await b.context());

  expect(root).toBe(b.root);
  expect(await titleOf(root, fromClaude)).toBe('von claude');
  expect(await exists(claudeOld as string)).toBe(false);
  expect(await exists(hub)).toBe(false);
  expect((await git(['remote'], { cwd: root })).stdout.trim()).toBe('');
  expect((await verifyRange(root)).invalid).toEqual([]);
});
