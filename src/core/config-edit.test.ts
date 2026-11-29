import { applyConfigEdit } from './config-edit.ts';

const SKIP = { type: 'boolean', description: 'Skip' };

test('a value inserted into a one-line object stays on that line in its separator style', () => {
  const text = '{\n  "props": { "note": { "type": "string", "description": "n" } }\n}\n';
  expect(applyConfigEdit(text, ['props', 'backstube.skip'], SKIP)).toBe(
    '{\n  "props": { "note": { "type": "string", "description": "n" }, ' +
      '"backstube.skip": { "type": "boolean", "description": "Skip" } }\n}\n',
  );
});

test('a compact one-line object gets a compact value', () => {
  expect(applyConfigEdit('{"a":1}\n', ['b'], { c: [1, 2], d: {}, e: [] })).toBe(
    '{"a":1,"b":{"c":[1,2],"d":{},"e":[]}}\n',
  );
});

test('a trailing comma in a one-line object is kept after the new key', () => {
  expect(applyConfigEdit('{ "a": 1, }\n', ['b'], ['x'])).toBe('{ "a": 1, "b": ["x"], }\n');
});
