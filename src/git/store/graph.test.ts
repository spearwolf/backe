/**
 * Differential-Tests der Primitive aus `history.ts`, die im Store laufen (backe.md §2.26): dieselbe
 * erzeugte Historie liegt einmal in einem Repo mit bekanntem Profil (Store) und einmal in einem
 * mit `--ref-format=reftable` (kein Profil, also die CLI); beide müssen dasselbe antworten. Die
 * Objekt-IDs sind in beiden gleich, der prozessweite Cache wird dazwischen geleert.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import fc from 'fast-check';
import { tempDir } from '../../../test/helpers/backlog.ts';
import { catchErrAsync } from '../../../test/helpers/catch.ts';
import type { BackeError } from '../../core/errors.ts';
import { git } from '../exec.ts';
import {
  clearGitCache,
  countCommits,
  isAncestor,
  listCommits,
  listFiles,
  listTree,
  objectInfo,
  prefetchTreeChanges,
  readBlobs,
  resolveCommit,
  rootCommits,
  treeChanges,
} from '../history.ts';
import { writeLocalState } from '../local-state.ts';
import type { ObjectFormat } from './objects.ts';
import { openRepo } from './profile.ts';

// Jeder Fall baut seine Historien über die git-CLI und vergleicht gegen sie; auf macOS kostet
// ein git-Prozess ein Vielfaches, dort reichen die 5 s des Vitest-Standards nicht.
vi.setConfig({ testTimeout: 60_000 });

/** Pfade, unter denen Datei und Verzeichnis wechseln und deren Sortierung an `/` hängt. */
const PATHS = ['a', 'a.b', 'a-b', 'a/x', 'a/y/z', 'b', 'b/c', 'b/c.d', 'ä', 'z'];
const KINDS = ['100644', '100755', '120000', '160000', 'delete'] as const;

type Change = { path: string; kind: (typeof KINDS)[number]; content: string };
type Node = { parents: number[]; changes: Change[] };

const change = fc.record({
  path: fc.constantFrom(...PATHS),
  kind: fc.constantFrom(...KINDS),
  content: fc.constantFrom('1', '2', 'b/c'),
});

/**
 * Commit `i` hat Parents unter `i`: meist einen, manchmal zwei (Merge), selten keinen (zweite
 * Wurzel). Mit `merges: false` eine Historie aus Ketten, wie sie der Sync-Branch trägt.
 */
function nodes(merges: boolean): fc.Arbitrary<Node[]> {
  return fc
    .array(
      fc.record({
        parents: fc.tuple(fc.nat(), fc.nat(), fc.nat({ max: 9 })),
        changes: fc.array(change, { minLength: 1, maxLength: 4 }),
      }),
      { minLength: 2, maxLength: 12 },
    )
    .map((raw) =>
      raw.map(({ parents: [p, q, roll], changes }, i): Node => {
        if (i === 0 || roll === 0) return { parents: [], changes };
        const first = p % i;
        const second = q % i;
        return {
          parents: merges && roll < 4 && second !== first ? [first, second] : [first],
          changes,
        };
      }),
    );
}

function stream(history: Node[], format: ObjectFormat): string {
  const lines: string[] = [];
  const data = (text: string) => lines.push(`data ${Buffer.byteLength(text)}`, text);
  const gitlink = (format === 'sha1' ? '1' : '2').repeat(format === 'sha1' ? 40 : 64);
  for (const [i, node] of history.entries()) {
    lines.push(`commit refs/heads/c${i}`, `mark :${i + 1}`);
    // Commit-Zeiten steigen mit jedem Commit, wie im Betrieb.
    lines.push(`committer T <t@example.org> ${1_700_000_000 + 60 * i} +0000`);
    data(`c${i}\n`);
    node.parents.forEach((p, k) => {
      lines.push(`${k === 0 ? 'from' : 'merge'} :${p + 1}`);
    });
    for (const { path, kind, content } of node.changes) {
      if (kind === 'delete') lines.push(`D ${path}`);
      else if (kind === '160000') lines.push(`M 160000 ${gitlink} ${path}`);
      else {
        lines.push(`M ${kind} inline ${path}`);
        data(`${content}\n`);
      }
    }
    lines.push('');
  }
  // Ein annotierter Tag auf den letzten Commit: Store und CLI schälen ihn gleich.
  lines.push('tag t', `from :${history.length}`, 'tagger T <t@example.org> 1700000000 +0000');
  data('t\n');
  return `${lines.join('\n')}\n`;
}

type State = 'loose' | 'packed' | 'gc' | 'alternates';

async function importRepo(history: Node[], format: ObjectFormat, refFormat: string, state: State) {
  const dir = await tempDir();
  await git(['init', '-q', `--object-format=${format}`, `--ref-format=${refFormat}`, dir], {
    cwd: dir,
  });
  const limit = state === 'loose' ? '100000' : '0';
  await git(['-c', `fastimport.unpackLimit=${limit}`, 'fast-import', '--quiet'], {
    cwd: dir,
    input: stream(history, format),
  });
  if (state === 'gc') await git(['gc', '-q'], { cwd: dir });
  if (state !== 'alternates') return dir;
  const clone = await tempDir();
  await git(['clone', '-q', '--shared', '--bare', dir, clone], { cwd: clone });
  return clone;
}

/** IDs der Commits `c<i>`, zuletzt die des Tags. */
async function oids(dir: string, count: number): Promise<string[]> {
  const refs = [...Array.from({ length: count }, (_, i) => `refs/heads/c${i}`), 'refs/tags/t'];
  const { stdout } = await git(['rev-parse', ...refs], { cwd: dir });
  return stdout.trim().split('\n');
}

/** Was `history.ts` über `pairs` antwortet; gleiche Antworten heißen gleiches Verhalten. */
async function answers(wc: string, all: string[], pairs: [number, number][]) {
  // Tags reicht kein Aufrufer an Abstammung und Commit-Listen weiter; nur Lesen schält sie.
  const tag = all.at(-1) as string;
  const ids = all.slice(0, -1);
  const out: unknown[] = [
    await resolveCommit(wc, tag),
    await listTree(wc, tag),
    await listFiles(wc, tag),
    await objectInfo(wc, [tag, `${tag}:a`, `${tag}:`]),
  ];
  for (const [i, j] of pairs) {
    const [x = '', y = ''] = [ids[i % ids.length], ids[j % ids.length]];
    const specs = [`${y}:`, `${y}:nope`, ...PATHS.map((p) => `${y}:${p}`), x];
    const tree = (await objectInfo(wc, [`${y}:`])).get(`${y}:`)?.oid as string;
    out.push(
      await resolveCommit(wc, y),
      await resolveCommit(wc, tree).catch((error: BackeError) => error.code),
      await listCommits(wc, { from: x, to: y }),
      await listCommits(wc, { from: undefined, to: y }),
      await isAncestor(wc, x, y),
      await countCommits(wc, x, y),
      await countCommits(wc, y, undefined),
      (await rootCommits(wc, y)).sort(),
      await treeChanges(wc, x, y),
      await treeChanges(wc, undefined, y),
      await listTree(wc, y),
      await listFiles(wc, y),
      await listFiles(wc, y, 'a'),
      await listFiles(wc, y, 'b/c'),
      await objectInfo(wc, specs),
      await readBlobs(wc, specs),
    );
    const info = await objectInfo(wc, [`${y}:a`, `${y}:b`]);
    for (const tree of [...info.values()].filter((o) => o?.type === 'tree')) {
      out.push(await listTree(wc, tree?.oid as string));
    }
  }
  return out;
}

/** Die git-Prozesse, die `fn` startet (`BACKE_TRACE_SPAWN`). */
async function spawns(fn: () => Promise<unknown>): Promise<string[]> {
  const file = join(await tempDir(), 'spawns.tsv');
  process.env.BACKE_TRACE_SPAWN = file;
  try {
    await fn();
  } finally {
    delete process.env.BACKE_TRACE_SPAWN;
  }
  return (await readFile(file, 'utf8').catch(() => '')).split('\n').filter(Boolean);
}

const CASES: [ObjectFormat, State, boolean][] = [
  ['sha1', 'loose', false],
  ['sha1', 'loose', true],
  ['sha1', 'gc', true],
  ['sha1', 'alternates', true],
  ['sha256', 'packed', false],
  ['sha256', 'gc', true],
];

test.each(CASES)(
  'store and CLI answer alike (%s, %s, merges: %s)',
  async (format, state, merges) => {
    await fc.assert(
      fc.asyncProperty(
        nodes(merges),
        fc.array(fc.tuple(fc.nat(), fc.nat()), { minLength: 2, maxLength: 4 }),
        async (history, pairs) => {
          const store = await importRepo(history, format, 'files', state);
          const cli = await importRepo(history, format, 'reftable', 'loose');
          expect(openRepo(store)).toBeDefined();
          expect(openRepo(cli)).toBeUndefined();
          const ids = await oids(store, history.length);
          expect(await oids(cli, history.length)).toEqual(ids);

          clearGitCache();
          let viaStore: unknown;
          expect(await spawns(async () => (viaStore = await answers(store, ids, pairs)))).toEqual(
            [],
          );
          clearGitCache();
          expect(await answers(cli, ids, pairs)).toEqual(viaStore);
        },
      ),
      { numRuns: 6 },
    );
  },
);

describe('the store reports what the CLI reports as an error', () => {
  async function repos() {
    const history: Node[] = [
      { parents: [], changes: [{ path: 'a', kind: '100644', content: '1' }] },
      { parents: [0], changes: [{ path: 'b', kind: '100644', content: '2' }] },
    ];
    const store = await importRepo(history, 'sha1', 'files', 'loose');
    const cli = await importRepo(history, 'sha1', 'reftable', 'loose');
    const ids = await oids(store, 2);
    const blob = (await objectInfo(store, [`${ids[1]}:b`])).get(`${ids[1]}:b`)?.oid as string;
    return { store, cli, ids: ids as [string, string], blob };
  }

  test('a missing commit or a blob where a commit belongs fails, missing specs are absent', async () => {
    const { store, cli, ids, blob } = await repos();
    const missing = 'f'.repeat(40);
    for (const wc of [store, cli]) {
      clearGitCache();
      for (const [a, b] of [
        [missing, ids[1]],
        [ids[0], missing],
        [blob, ids[1]],
      ] as const) {
        expect((await catchErrAsync(() => isAncestor(wc, a, b))).code).toBe('unexpected');
        if (a === blob) continue;
        expect((await catchErrAsync(() => listCommits(wc, { from: a, to: b }))).code).toBe(
          'unexpected',
        );
        expect((await catchErrAsync(() => countCommits(wc, a, b))).code).toBe('unexpected');
      }
      expect((await catchErrAsync(() => treeChanges(wc, missing, ids[1]))).code).toBe('unexpected');
      expect((await catchErrAsync(() => listTree(wc, blob))).code).toBe('unexpected');
      expect((await catchErrAsync(() => rootCommits(wc, missing))).code).toBe('unexpected');
      expect(await readBlobs(wc, [missing, `${missing}:a`, `${blob}:a`])).toEqual(
        new Map([
          [missing, null],
          [`${missing}:a`, null],
          [`${blob}:a`, null],
        ]),
      );
    }
    // `rev-list` überginge den Blob still; der Store meldet ihn, statt Commits zu verschweigen.
    clearGitCache();
    expect(await listCommits(cli, { from: blob, to: ids[1] })).toHaveLength(2);
    expect((await catchErrAsync(() => listCommits(store, { from: blob, to: ids[1] }))).code).toBe(
      'unexpected',
    );
  });

  test('without a profile everything goes to the CLI, prefetching included', async () => {
    const { store, cli, ids } = await repos();
    const pairs = [{ parent: ids[0], sha: ids[1] }];
    clearGitCache();
    expect(await spawns(() => prefetchTreeChanges(store, pairs))).toHaveLength(0);
    expect(await spawns(() => prefetchTreeChanges(cli, pairs))).toHaveLength(1);
    // Aus dem Cache, den die CLI eben gefüllt hat.
    expect(await spawns(() => treeChanges(cli, ids[0], ids[1]))).toHaveLength(0);
    expect(await spawns(() => isAncestor(cli, ids[0], ids[1]))).toHaveLength(1);
    expect(await spawns(() => isAncestor(store, ids[0], ids[1]))).toHaveLength(0);
  });
});

test('root checkpoints across fresh processes agree with rev-list --max-parents=0', async () => {
  await fc.assert(
    fc.asyncProperty(
      // Commit 1 ist immer eine zweite Wurzel; spätere Merges führen beide oft zusammen.
      nodes(true).map((h) => h.map((node, i) => (i === 1 ? { ...node, parents: [] } : node))),
      fc.array(fc.nat(), { minLength: 1, maxLength: 6 }),
      fc.constantFrom('keep', 'garbage', 'gone'),
      async (history, picks, damage) => {
        const wc = await importRepo(history, 'sha1', 'files', 'loose');
        const ids = (await oids(wc, history.length)).slice(0, -1);
        // Aufsteigend: Spätere Gänge treffen auf Checkpoints der früheren; zuletzt die Spitze.
        const revs = [...picks.map((p) => p % ids.length).sort((a, b) => a - b), ids.length - 1];
        for (const [n, index] of revs.entries()) {
          const rev = ids[index] as string;
          // Ein frischer Prozess kennt nur die Checkpoints auf der Platte.
          clearGitCache();
          if (n === 1 && damage === 'garbage') await writeLocalState(wc, 'roots', '{"commit":');
          if (n === 1 && damage === 'gone') {
            const commit = 'f'.repeat(40);
            await writeLocalState(wc, 'roots', JSON.stringify([{ commit, roots: [commit] }]));
          }
          const cli = await git(['rev-list', '--max-parents=0', rev], { cwd: wc });
          const expected = cli.stdout.split('\n').filter(Boolean).sort();
          expect((await rootCommits(wc, rev)).sort()).toEqual(expected);
        }
      },
    ),
    { numRuns: 30 },
  );
});
