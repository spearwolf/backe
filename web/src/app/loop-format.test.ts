import { ageSince, formatAge, isWebUrl, shortSha } from './loop-format.ts';

test('formatAge picks the unit by size', () => {
  expect(formatAge(12_000)).toBe('12 s');
  expect(formatAge(59_999)).toBe('59 s');
  expect(formatAge(60_000)).toBe('1 min');
  expect(formatAge(3_600_000)).toBe('1 h');
  expect(formatAge(3_600_000 + 3 * 60_000)).toBe('1 h 3 min');
  expect(formatAge(2 * 86_400_000)).toBe('2 d');
  expect(formatAge(-5000)).toBe('0 s');
});

test('ageSince measures against the given now', () => {
  const now = Date.parse('2026-11-28T10:00:12Z');
  expect(ageSince('2026-11-28T10:00:00Z', now)).toBe('12 s');
  expect(ageSince(null, now)).toBeUndefined();
  expect(ageSince('nonsense', now)).toBeUndefined();
});

test('shortSha and isWebUrl', () => {
  expect(shortSha('0123456789abcdef')).toBe('0123456');
  expect(shortSha(null)).toBeUndefined();
  expect(isWebUrl('https://example.org/s/1')).toBe(true);
  expect(isWebUrl('javascript:alert(1)')).toBe(false);
  expect(isWebUrl('worker-7')).toBe(false);
});
