import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tempDir } from '../../test/helpers/backlog.ts';
import type { BackeError } from '../core/errors.ts';
import { setLocale } from '../i18n/locale.ts';
import { LoopConfigSchema, readLoopConfig } from './config.ts';

async function write(text: string): Promise<string> {
  const file = join(await tempDir(), 'config.jsonc');
  await writeFile(file, text);
  return file;
}

async function failure(text: string): Promise<BackeError> {
  const error = await readLoopConfig(await write(text)).then(
    () => undefined,
    (e: unknown) => e as BackeError,
  );
  if (!error) throw new Error('expected a failure');
  return error;
}

test('a missing file yields undefined', async () => {
  expect(await readLoopConfig(join(await tempDir(), 'config.jsonc'))).toBeUndefined();
});

test('a minimal file yields the defaults', async () => {
  const config = await readLoopConfig(await write('{ "human": "spw" }'));
  expect(config).toMatchObject({
    target: 'default',
    merge: { strategy: 'squash', via: 'git' },
    workflow: 'direct',
    workflows: {},
    harness: 'claude-acp',
    harnesses: {},
    repos: {},
    slots: ['bs-w1', 'bs-w2'],
    reviewer: 'bs-review',
    triage: 'bs-triage',
    triage_targets: { relief_min: 0.3, veto_max: 0.1 },
    questions: { via: 'backlog', as: 'bs-ask', live_wait_min: 120 },
    human: 'spw',
    gates: { plan: false, split: true, sprint: false },
    ports: { base: 41000, span: 100 },
    limits: {
      attempts: 2,
      review_rounds: 3,
      integrate_rounds: 3,
      push_retries: 3,
      plan_tasks: 15,
      split_parts: 12,
      phase_timeout_min: 240,
      verify_timeout_min: 30,
      verify_concurrency: 1,
      tick_s: 60,
    },
    session_title: '{id} · {phase} · {title}',
  });
  expect(config?.worktrees).toBeUndefined();
  expect(config?.notify).toBeUndefined();
});

test('JSONC with comments and trailing commas is read', async () => {
  const config = await readLoopConfig(
    await write(
      '{\n  // wer entscheidet\n  "human": "spw", /* x */\n  "limits": { "tick_s": 5, },\n}',
    ),
  );
  expect(config?.limits.tick_s).toBe(5);
  expect(config?.limits.attempts).toBe(2);
});

test('repos, harnesses and workflows are parsed with their defaults', async () => {
  const config = await readLoopConfig(
    await write(`{
      "human": "spw",
      "harnesses": { "h": { "runtime": "acp", "command": ["x"] } },
      "repos": { "webapp": { "verify": ["pnpm test"], "prepare": { "run": ["a"] } } },
      "workflows": { "w": { "repo": "none", "cwd": "scratch", "phases": [{ "name": "run" }] } },
      "notify": { "command": ["ntfy"] }
    }`),
  );
  expect(config?.harnesses.h).toEqual({ runtime: 'acp', command: ['x'], mode: 'default' });
  expect(config?.repos.webapp).toEqual({
    local_files: [],
    prepare: { run: ['a'], when_changed: [] },
    verify: ['pnpm test'],
    keep: [],
    add_dirs: [],
  });
  expect(config?.workflows.w?.phases[0]).toEqual({
    name: 'run',
    role: 'slot',
    skills: [],
    proposal_skills: [],
    fresh_base: false,
  });
  expect(config?.notify).toEqual({ command: ['ntfy'] });
});

test('harness mode and session_meta pass through; session_meta must be an object', async () => {
  const meta = { claudeCode: { options: { settings: { remoteControlAtStartup: false } } } };
  const config = await readLoopConfig(
    await write(
      JSON.stringify({
        human: 'spw',
        harnesses: { h: { runtime: 'acp', command: ['x'], mode: 'plan', session_meta: meta } },
      }),
    ),
  );
  expect(config?.harnesses.h).toEqual({
    runtime: 'acp',
    command: ['x'],
    mode: 'plan',
    session_meta: meta,
  });
  const error = await failure(
    '{ "human": "spw", "harnesses": { "h": { "runtime": "acp", "command": ["x"], "session_meta": 1 } } }',
  );
  expect(error.message).toContain('harnesses.h.session_meta');
});

test('harness skills_dir stays as written, with ~; it must be a string', async () => {
  const config = await readLoopConfig(
    await write(
      '{ "human": "spw", "harnesses": { "h": { "runtime": "acp", "command": ["x"], "skills_dir": "~/.claude/skills" } } }',
    ),
  );
  expect(config?.harnesses.h?.skills_dir).toBe('~/.claude/skills');
  const error = await failure(
    '{ "human": "spw", "harnesses": { "h": { "runtime": "acp", "command": ["x"], "skills_dir": 1 } } }',
  );
  expect(error.message).toContain('harnesses.h.skills_dir');
});

test('limits.attempts of 0 is a validation error with the key path', async () => {
  const error = await failure('{ "human": "spw", "limits": { "attempts": 0 } }');
  expect(error.code).toBe('validation');
  expect(error.message).toContain('limits.attempts');
});

test('an unknown key is a validation error with its path', async () => {
  const error = await failure('{ "human": "spw", "limitz": {} }');
  expect(error.code).toBe('validation');
  expect(error.message).toContain('limitz');
  const nested = await failure('{ "human": "spw", "limits": { "tickk": 1 } }');
  expect(nested.message).toContain('limits');
  expect(nested.message).toContain('tickk');
});

test('gates.paths is an unknown key: no path gates before the merge (backstube.md §3.30)', async () => {
  const error = await failure('{ "human": "spw", "gates": { "paths": ["**/migrations/**"] } }');
  expect(error.code).toBe('validation');
  expect(error.message).toContain('gates');
  expect(error.message).toContain('paths');
});

test('repos.<name>.sources is an unknown key: where the docs lie, the context files of the repo say (backstube.md §2.10.4)', async () => {
  const error = await failure('{ "human": "spw", "repos": { "webapp": { "sources": {} } } }');
  expect(error.code).toBe('validation');
  expect(error.message).toContain('sources');
});

test('a missing human is a validation error', async () => {
  const error = await failure('{}');
  expect(error.code).toBe('validation');
  expect(error.message).toContain('human');
});

test('target sprint is a validation error pointing to backstube.md §2.6.1, in both languages', async () => {
  const text = '{ "human": "spw", "target": "sprint" }';
  setLocale('en');
  const en = await failure(text);
  expect(en.code).toBe('validation');
  expect(en.message).toContain('backstube.md §2.6.1');
  setLocale('de');
  const de = await failure(text);
  expect(de.message).toContain('backstube.md §2.6.1');
  expect(de.message).not.toBe(en.message);
  setLocale('en');
});

test('merge.via github-pr is a validation error pointing to backstube.md §2.6.5, in both languages', async () => {
  const text = '{ "human": "spw", "merge": { "via": "github-pr" } }';
  setLocale('en');
  const en = await failure(text);
  expect(en.code).toBe('validation');
  expect(en.message).toContain('merge.via');
  expect(en.message).toContain('github-pr');
  expect(en.message).toContain('backstube.md §2.6.5');
  setLocale('de');
  const de = await failure(text);
  expect(de.code).toBe('validation');
  expect(de.message).toContain('backstube.md §2.6.5');
  expect(de.message).not.toBe(en.message);
  setLocale('en');
  expect(
    (await readLoopConfig(await write('{ "human": "spw", "merge": { "via": "git" } }')))?.merge.via,
  ).toBe('git');
});

test('questions.via remote-control is a validation error pointing to backstube.md §4.2, in both languages', async () => {
  const text = '{ "human": "spw", "questions": { "via": "remote-control" } }';
  setLocale('en');
  const en = await failure(text);
  expect(en.code).toBe('validation');
  expect(en.message).toContain('questions.via');
  expect(en.message).toContain('remote-control');
  expect(en.message).toContain('backstube.md §4.2');
  expect(en.hint).toContain('backlog');
  setLocale('de');
  const de = await failure(text);
  expect(de.code).toBe('validation');
  expect(de.message).toContain('backstube.md §4.2');
  expect(de.message).not.toBe(en.message);
  expect(de.hint).not.toBe(en.hint);
  setLocale('en');
  const backlog = await readLoopConfig(
    await write('{ "human": "spw", "questions": { "via": "backlog" } }'),
  );
  expect(backlog?.questions.via).toBe('backlog');
});

test('merge.strategy rebase is a validation error pointing to backstube.md §4.2, in both languages', async () => {
  const text = '{ "human": "spw", "merge": { "strategy": "rebase" } }';
  setLocale('en');
  const en = await failure(text);
  expect(en.code).toBe('validation');
  expect(en.message).toContain('merge.strategy');
  expect(en.message).toContain('rebase');
  expect(en.message).toContain('backstube.md §4.2');
  expect(en.hint).toContain('squash');
  setLocale('de');
  const de = await failure(text);
  expect(de.code).toBe('validation');
  expect(de.message).toContain('backstube.md §4.2');
  expect(de.message).not.toBe(en.message);
  expect(de.hint).not.toBe(en.hint);
  setLocale('en');
  for (const strategy of ['squash', 'merge']) {
    const text = `{ "human": "spw", "merge": { "strategy": "${strategy}" } }`;
    expect((await readLoopConfig(await write(text)))?.merge.strategy).toBe(strategy);
  }
});

test('a syntax error names file and line', async () => {
  setLocale('en');
  const error = await failure('{\n  "human": \n');
  expect(error.code).toBe('validation');
  expect(error.message).toMatch(/config\.jsonc:\d+:/);
});

test('the repo entry from the spec example parses verbatim', async () => {
  const config = await readLoopConfig(
    await write(`{
  "human": "spw",
  "repos": {
    "webapp": {
      "local_files": ["CLAUDE.local.md", ".claude/settings.local.json"],
      "prepare": { "run": ["pnpm install --frozen-lockfile"], "when_changed": ["pnpm-lock.yaml"] },
      "verify": ["pnpm lint", "pnpm test"],  // Pflicht für Auto-Merge
      "keep": ["node_modules", ".cache"],    // bleibt liegen
      "add_dirs": [],
      "worktrees": null                      // eigener Ort
    }
  }
}`),
  );
  expect(config?.repos.webapp?.verify).toEqual(['pnpm lint', 'pnpm test']);
  expect(config?.repos.webapp?.worktrees).toBeNull();
});

test('a workflow needs at least one phase and a valid state_after', () => {
  const ok = (w: unknown) => LoopConfigSchema.safeParse({ human: 'spw', workflows: { w } }).success;
  expect(ok({ repo: 'none', cwd: 'scratch', phases: [] })).toBe(false);
  expect(ok({ repo: 'none', cwd: 'scratch', phases: [{ name: 'a', state_after: 'nope' }] })).toBe(
    false,
  );
  expect(ok({ repo: 'none', cwd: 'scratch', phases: [{ name: 'a', state_after: 'review' }] })).toBe(
    true,
  );
});

test('harness mode auto loads: the blocklist hook guards its sessions (backstube.md §3.32)', async () => {
  const text = `{ "human": "spw", "harnesses": { "claude-acp": { "runtime": "acp", "command": ["x"], "mode": "auto" } } }`;
  const cfg = await readLoopConfig(await write(text));
  expect(cfg?.harnesses['claude-acp']?.mode).toBe('auto');
});

test('a triage_harness missing from harnesses is a validation error, in both languages', async () => {
  const text = (triage: string) =>
    `{ "human": "spw", "triage_harness": "${triage}", "harnesses": { "opencode-triage": { "runtime": "acp", "command": ["opencode", "acp"], "model": "kimi" } } }`;
  setLocale('en');
  const en = await failure(text('opencode-triag'));
  expect(en.code).toBe('validation');
  expect(en.message).toContain('opencode-triag');
  expect(en.hint).toContain('opencode-triage');
  setLocale('de');
  const de = await failure(text('opencode-triag'));
  expect(de.message).not.toBe(en.message);
  setLocale('en');
  const ok = await readLoopConfig(await write(text('opencode-triage')));
  expect(ok?.triage_harness).toBe('opencode-triage');
  expect(ok?.harnesses['opencode-triage']?.model).toBe('kimi');
});

test('notify.events takes only known events; a typo is a validation error naming the path', async () => {
  const text = (events: string) =>
    `{ "human": "spw", "notify": { "command": ["notify-send"], "events": [${events}] } }`;
  const e = await failure(text('"questions"'));
  expect(e.code).toBe('validation');
  expect(e.message).toContain('notify.events');
  const ok = await readLoopConfig(
    await write(text('"question", "escalated", "stalled", "stuck", "done"')),
  );
  expect(ok?.notify?.events).toHaveLength(5);
});

test('questions.live_wait_min: Default 120, 0 gültig, negativ und gebrochen sind validation', async () => {
  const wait = (v: string) => `{ "human": "spw", "questions": { "live_wait_min": ${v} } }`;
  expect((await readLoopConfig(await write('{ "human": "spw" }')))?.questions.live_wait_min).toBe(
    120,
  );
  expect((await readLoopConfig(await write(wait('0'))))?.questions.live_wait_min).toBe(0);
  expect((await failure(wait('-1'))).code).toBe('validation');
  expect((await failure(wait('1.5'))).code).toBe('validation');
  expect((await failure(wait('"120"'))).code).toBe('validation');
});
