/**
 * Gemeinsamer Bestand der Tests für Graph, Liste und Details im Tab Loop: drei Issues im Bereich,
 * eines läuft in `build` auf `bs-w1`, das dritte hängt am ersten.
 */
import type { LoopState } from '@backe/loop/read-model-types.ts';
import { loopState } from './loop-view.tsx';
import { testIssue, tid } from './state.ts';

export const [T1, T2, T3] = [tid(1), tid(2), tid(3)] as [string, string, string];

export const run = (
  id: string,
  issue: string,
  over: Partial<LoopState['runs'][number]> = {},
): LoopState['runs'][number] => ({
  id,
  issue,
  phase: 'build',
  slot: 'bs-w1',
  harness: 'claude',
  status: 'running',
  started_at: '2026-11-28T09:55:12Z',
  heartbeat_at: '2026-11-28T10:00:07Z',
  ...over,
});

/**
 * Läufe über `builds` Durchgänge (backstube.md §2.14): je ein erledigter Build und ein Review, auf
 * das der nächste Build als Rücksprung folgt; der letzte Build läuft. Für den Workflow
 * `build → review → merge`.
 */
export function passRuns(issue: string, builds: number): LoopState['runs'][number][] {
  const at = (n: number) => new Date(Date.UTC(2026, 10, 28, 9, n * 5)).toISOString();
  return Array.from({ length: builds }, (_, i) => {
    const build = run(`b${i}`, issue, { started_at: at(2 * i) });
    if (i === builds - 1) return [build];
    const ended = { status: 'done' as const, ended_at: at(2 * i + 1) };
    return [
      { ...build, ...ended },
      run(`v${i}`, issue, { phase: 'review', slot: 'bs-rv', started_at: at(2 * i + 1), ...ended }),
    ];
  }).flat();
}

export function scopeState(over: Partial<LoopState> = {}): LoopState {
  return loopState({
    scope: [T1, T2, T3],
    orders: [
      { id: 1, kind: 'sprint', ref: 's-1', state: 'active', open: 1, done: 0, issues: [T2] },
    ],
    slots: [{ handle: 'bs-w1', role: 'slot', issue: T1, phase: 'build', run: 'r1' }],
    runs: [run('r1', T1)],
    ...over,
  });
}

export function scopeIssues(): ReturnType<typeof testIssue>[] {
  return [
    testIssue(1, {
      title: 'Build the oven',
      props: {
        'backstube.workflow': 'default',
        'backstube.phase': 'build',
        'backstube.status': 'running',
      },
    }),
    testIssue(2, { title: 'Knead the dough' }),
    testIssue(3, { title: 'Bake the bread', depends_on: [T1] }),
  ];
}
