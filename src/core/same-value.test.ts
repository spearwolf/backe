import { sameValue } from './same-value.ts';

test('key order does not matter, array order does', () => {
  expect(sameValue({ a: 1, b: [1, 2] }, { b: [1, 2], a: 1 })).toBe(true);
  expect(sameValue([1, 2], [2, 1])).toBe(false);
});

test('a key holding undefined counts as absent', () => {
  expect(sameValue({ type: 'enum', ordered: undefined }, { type: 'enum' })).toBe(true);
  expect(sameValue({ a: null }, {})).toBe(false);
});

test('arrays and objects, null and objects, and different primitives differ', () => {
  expect(sameValue([], {})).toBe(false);
  expect(sameValue(null, {})).toBe(false);
  expect(sameValue(1, '1')).toBe(false);
  expect(sameValue({ v: { w: [1, { x: 2 }] } }, { v: { w: [1, { x: 2 }] } })).toBe(true);
  expect(sameValue({ v: { w: [1, { x: 2 }] } }, { v: { w: [1, { x: 3 }] } })).toBe(false);
});
