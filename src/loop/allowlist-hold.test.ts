import type { Issue } from '../core/schemas.ts';
import { allowlistHold, type Denial } from './allowlist-hold.ts';
import { LoopConfigSchema } from './config.ts';
import type { RunRow } from './db/tables.ts';
import { resolveWorkflows } from './workflows.ts';

const cfg = (allow?: string[]) =>
  LoopConfigSchema.parse({
    human: 'spw',
    repos: { bakery: { verify: ['npm run lint'] } },
    harnesses: { claude: { runtime: 'acp', command: ['x'], ...(allow ? { allow } : {}) } },
    harness: 'claude',
  });

const issue = (props: Record<string, unknown> = {}): Issue =>
  ({
    id: 'ab-1',
    title: 't',
    state: 'in_progress',
    assignee: 'bs-w1',
    repos: ['bakery'],
    props: {
      'backstube.workflow': 'direct',
      'backstube.phase': 'build',
      'backstube.status': 'failed',
      ...props,
    },
  }) as unknown as Issue;

const run: RunRow = {
  id: 'r1',
  issue_id: 'ab-1',
  phase: 'build',
  slot: 'bs-w1',
  harness: 'claude',
  cwd: '/wt',
  handle: 'h',
  status: 'failed',
  started_at: '2026-12-03T10:00:00Z',
  heartbeat_at: '2026-12-03T10:00:00Z',
  ended_at: '2026-12-03T10:05:00Z',
  acp_session: null,
  resumed_from: null,
  asking_since: null,
};

const denied = (command: string, reason = 'not_listed'): Denial => ({
  view: { kind: 'execute', command, paths: [] },
  reason,
});

const hold = (c = cfg(), i = issue(), denials: Denial[] = [denied('npm test')]) =>
  allowlistHold({
    issue: i,
    run,
    denials: new Map([[run.id, denials]]),
    cfg: c,
    workflows: resolveWorkflows(c),
    order: undefined,
  });

/** Eine eigene, schmale Allowlist: Nur sie lehnt etwas ab, die Vorgabe erlaubt alles außer der Sperrliste. */
const narrow = cfg(['execute:npm run lint']);

test('a failed phase whose run hit the allowlist hangs there while the allowlist still rejects', () => {
  expect(hold(narrow)).toEqual(['npm test']);
});

test('once the allowlist a start would use allows every rejected request, nothing holds', () => {
  expect(hold(cfg(['execute:npm test']))).toBeUndefined();
  // Ohne eigenes `allow` erlaubt die Vorgabe jede Anfrage außerhalb der Sperrliste.
  expect(hold(cfg())).toBeUndefined();
});

test('only rejections for not being listed count, and only on a failed phase with that run', () => {
  expect(hold(cfg(), issue(), [denied('rm -rf /', 'denylist')])).toBeUndefined();
  expect(hold(cfg(), issue({ 'backstube.status': 'done' }))).toBeUndefined();
  expect(
    allowlistHold({
      issue: issue(),
      run,
      denials: new Map(),
      cfg: cfg(),
      workflows: resolveWorkflows(cfg()),
      order: undefined,
    }),
  ).toBeUndefined();
});

test('a request without a command is named by its kind, each only once', () => {
  expect(
    hold(narrow, issue(), [
      denied('npm test'),
      denied('npm test'),
      { view: { kind: 'fetch', paths: [] }, reason: 'not_listed' },
    ]),
  ).toEqual(['npm test', 'fetch']);
});
