import { describe, expect, it } from 'vitest';
import type { Issue } from '../../core/schemas.ts';
import { approvalOf, gatedPaths, MERGE_GATE_PREFIX } from './gates.ts';

const decision = (state: string, chosen?: string) =>
  ({ state, props: chosen ? { 'decision.chosen': chosen } : {} }) as unknown as Issue;

describe('gatedPaths', () => {
  it.each([
    ['**/migrations/**', 'db/migrations/001.sql', true],
    ['**/migrations/**', 'db/migration.ts', false],
    ['pnpm-lock.yaml', 'pnpm-lock.yaml', true],
    ['pnpm-lock.yaml', 'packages/a/pnpm-lock.yaml', false],
    ['.github/workflows/**', '.github/workflows/ci.yml', true],
    ['.github/workflows/**', 'src/.github/workflows/ci.yml', false],
  ])('Muster %s gegen %s: %s', (pattern, path, hit) => {
    expect(gatedPaths([path], [pattern])).toEqual(hit ? [path] : []);
  });

  it('leere Muster und leere Pfade ergeben []', () => {
    expect(gatedPaths(['a.ts'], [])).toEqual([]);
    expect(gatedPaths([], ['**'])).toEqual([]);
  });

  it('liefert nur die treffenden Pfade in Eingabereihenfolge', () => {
    expect(gatedPaths(['b/x.sql', 'a.ts', 'c/x.sql'], ['**/*.sql'])).toEqual([
      'b/x.sql',
      'c/x.sql',
    ]);
  });
});

describe('approvalOf', () => {
  it.each([
    [undefined, 'none'],
    [decision('open'), 'pending'],
    [decision('in_progress'), 'pending'],
    [decision('done', 'merge'), 'approved'],
    [decision('done', 'hold'), 'declined'],
    [decision('done'), 'declined'],
    [decision('cancelled', 'merge'), 'declined'],
    [decision('rejected', 'merge'), 'declined'],
  ])('%j → %s', (issue, expected) => {
    expect(approvalOf(issue)).toBe(expected);
  });
});

it('MERGE_GATE_PREFIX', () => {
  expect(MERGE_GATE_PREFIX).toBe('merge_gate:');
});
