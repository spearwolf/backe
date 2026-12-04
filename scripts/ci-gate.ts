/**
 * Gate der CI (`backe.md §2.21`): Braucht ein Commit einen Testlauf, oder ist sein Inhalt schon
 * grün geprüft? Geprüft ist er, wenn er genau einen Parent hat, gegenüber diesem nur die Dateien
 * eines Release-Commits ändert (in `package.json` nur `version`) und der Parent einen grünen
 * CI-Lauf auf `main` hat. Der Release-PR und sein Merge-Commit testen dann nicht noch einmal,
 * was der Code-Commit darunter schon bewiesen hat. Im Zweifel: testen.
 *
 * Aufruf: `node scripts/ci-gate.ts <sha>`; schreibt `test=true|false` nach stdout (für
 * `$GITHUB_OUTPUT`) und die Begründung nach stderr. Braucht `git` mit dem Parent im Clone
 * (`fetch-depth: 2`) und `gh` mit `GH_TOKEN` (`actions: read`) und `GITHUB_REPOSITORY`.
 */
import { execFile } from 'node:child_process';
import { argv, env, stderr, stdout } from 'node:process';
import { promisify } from 'node:util';

const RELEASE_FILES = new Set(['CHANGELOG.md', '.release-please-manifest.json', 'package.json']);

export interface GateIo {
  parents(sha: string): Promise<string[]>;
  changed(from: string, to: string): Promise<string[]>;
  file(rev: string, path: string): Promise<string>;
  ciGreen(sha: string): Promise<boolean>;
}

export interface GateResult {
  test: boolean;
  reason: string;
}

function withoutVersion(json: string): string {
  const { version: _, ...rest } = JSON.parse(json);
  return JSON.stringify(rest);
}

export async function needsTests(sha: string, io: GateIo): Promise<GateResult> {
  const parents = await io.parents(sha);
  const [parent] = parents;
  if (parents.length !== 1 || parent === undefined)
    return { test: true, reason: `${parents.length} parents` };
  const files = await io.changed(parent, sha);
  const other = files.find((f) => !RELEASE_FILES.has(f));
  if (other) return { test: true, reason: `changes ${other}` };
  if (files.includes('package.json')) {
    try {
      const [before, after] = await Promise.all([
        io.file(parent, 'package.json'),
        io.file(sha, 'package.json'),
      ]);
      if (withoutVersion(before) !== withoutVersion(after)) {
        return { test: true, reason: 'package.json changes more than version' };
      }
    } catch (e) {
      return { test: true, reason: `package.json unreadable: ${(e as Error).message}` };
    }
  }
  if (!(await io.ciGreen(parent)))
    return { test: true, reason: `no green CI run on main for ${parent}` };
  return { test: false, reason: `release files only, ${parent} is green on main` };
}

const run = promisify(execFile);
const out = async (cmd: string, args: string[]) => (await run(cmd, args)).stdout.trim();

const realIo: GateIo = {
  parents: async (sha) =>
    (await out('git', ['rev-list', '--parents', '-n', '1', sha])).split(' ').slice(1),
  changed: async (from, to) =>
    (await out('git', ['diff', '--name-only', '--no-renames', from, to]))
      .split('\n')
      .filter(Boolean),
  file: (rev, path) => out('git', ['show', `${rev}:${path}`]),
  ciGreen: async (sha) => {
    const runs = `repos/${env.GITHUB_REPOSITORY}/actions/workflows/ci.yml/runs`;
    const query = `?head_sha=${sha}&event=push&branch=main&status=success&per_page=1`;
    return (await out('gh', ['api', runs + query, '--jq', '.total_count'])) !== '0';
  },
};

if (import.meta.main) {
  const sha = argv[2];
  if (!sha) throw new Error('usage: node scripts/ci-gate.ts <sha>');
  const { test, reason } = await needsTests(sha, realIo);
  stderr.write(
    `ci-gate: ${sha.slice(0, 7)}: ${test ? 'tests needed' : 'already tested'} (${reason})\n`,
  );
  stdout.write(`test=${test}\n`);
}
