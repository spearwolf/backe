import { catchErr, reasonOf } from '../../test/helpers/catch.ts';
import { cfg, I, snap } from '../../test/helpers/snapshot.ts';
import { BacklogConfigSchema, type PropDeclaration } from '../core/schemas.ts';
import { readJsonc } from '../store/jsonc.ts';
import { BACKLOG_CONFIG } from '../store/layout.ts';
import type { BacklogSnapshot } from '../store/snapshot.ts';
import { type ApplyContext, applyOperation } from './apply.ts';
import { applyBatch } from './batch.ts';
import type { Operation } from './operation.ts';
import {
  checkPropFilter,
  checkProps,
  type PropFilter,
  parsePropAssignment,
  parsePropFilter,
  propMatches,
  propViolations,
} from './props.ts';
import { isViolation, taintKeys } from './replay.ts';

const config = cfg({
  props: {
    severity: {
      type: 'enum',
      values: ['critical', 'high', 'medium', 'low', 'info'],
      ordered: true,
      description: 'Schwere',
    },
    estimate_h: { type: 'number', description: 'Schätzung' },
    points: { type: 'integer', description: 'Punkte' },
    done_flag: { type: 'boolean', description: 'Flag' },
    note: { type: 'string', description: 'Notiz' },
    blob: { type: 'json', description: 'Beliebig' },
    area: { type: 'enum', values: ['a', 'b'], description: 'Bereich' },
  },
});

const hasK: PropFilter = { key: 'k', op: 'has' };

describe('checkProps', () => {
  test.each([
    [{ severity: 'urgent' }, 'severity'],
    [{ estimate_h: '4' }, 'estimate_h'],
    [{ estimate_h: Number.POSITIVE_INFINITY }, 'estimate_h'],
    [{ points: 1.5 }, 'points'],
    [{ done_flag: 'yes' }, 'done_flag'],
    [{ note: 3 }, 'note'],
    [{ area: 1 }, 'area'],
  ])('declared types reject %o', (touched, key) =>
    expect(catchErr(() => checkProps(config, touched)).details).toEqual({ reason: 'prop', key }),
  );

  test('the error is a validation error naming the key', () => {
    const err = catchErr(() => checkProps(config, { points: 'x' }));
    expect(err.code).toBe('validation');
    expect(err.message).toContain('points');
  });

  test.each([
    [{ points: 'x' }, 'Property »points« erwartet integer, bekam »x«'],
    [{ note: 3 }, 'Property »note« erwartet string, bekam 3'],
    [{ area: ['a'] }, 'Property »area« erwartet enum (a, b), bekam ["a"]'],
  ])('the message quotes strings with »…« and shows other values as JSON: %o', (props, message) =>
    expect(catchErr(() => checkProps(config, props)).message).toBe(message),
  );

  test('valid values pass', () =>
    expect(() =>
      checkProps(config, {
        severity: 'high',
        estimate_h: 4.5,
        points: 3,
        done_flag: false,
        note: 'x',
        blob: { a: [1, 'b'] },
        area: 'a',
      }),
    ).not.toThrow());

  test('null removes a declared key without a type check', () =>
    expect(() => checkProps(config, { severity: null })).not.toThrow());

  test('only touched keys are checked', () =>
    expect(() => checkProps(config, { other: 1 })).not.toThrow());

  test('props_strict rejects undeclared keys', () =>
    expect(
      catchErr(() => checkProps({ ...config, props_strict: true }, { other: 1 })).details,
    ).toEqual({ reason: 'prop', key: 'other' }));

  test('props_strict still allows removing an undeclared key', () =>
    expect(() => checkProps({ ...config, props_strict: true }, { other: null })).not.toThrow());
});

describe('parsePropAssignment', () => {
  test('k=v yields a string, possibly empty', () => {
    expect(parsePropAssignment('github.issue=42')).toEqual(['github.issue', '42']);
    expect(parsePropAssignment('k=')).toEqual(['k', '']);
    expect(parsePropAssignment('k=a=b')).toEqual(['k', 'a=b']);
  });

  test('k:=json yields the parsed value', () => {
    expect(parsePropAssignment('estimate_h:=4')).toEqual(['estimate_h', 4]);
    expect(parsePropAssignment('tags:=["sso","auth"]')).toEqual(['tags', ['sso', 'auth']]);
    expect(parsePropAssignment('k:=true')).toEqual(['k', true]);
    expect(parsePropAssignment('k:={"a":{"b":[1]}}')).toEqual(['k', { a: { b: [1] } }]);
  });

  test.each([
    'k:=1e999',
    'k:=-0',
    'k:=null',
    'k:=[1,null]',
    'k:={"a":null}',
    'k:=[-0]',
    'k:=[1e999]',
    'k:={"__proto__":1}',
    'k:={"a":{"__proto__":1}}',
    'k:=[{"__proto__":{}}]',
    'K=1',
    'k:={',
    'k>=1',
    'nokey',
  ])('rejects %s', (expr) =>
    expect(catchErr(() => parsePropAssignment(expr)).code).toBe('validation'),
  );

  test('the key appears in the message', () =>
    expect(catchErr(() => parsePropAssignment('mykey:=null')).message).toContain('mykey'));
});

describe('parsePropFilter', () => {
  test('k=a,b lists string alternatives', () =>
    expect(parsePropFilter('k=a,b')).toEqual({
      key: 'k',
      op: 'eq',
      values: ['a', 'b'],
      structural: false,
    }));

  test('k:=json carries exactly one parsed value, commas included', () =>
    expect(parsePropFilter('k:="a,b"')).toEqual({
      key: 'k',
      op: 'eq',
      values: ['a,b'],
      structural: true,
    }));

  test('k:=json rejects invalid values', () =>
    expect(catchErr(() => parsePropFilter('k:=null')).code).toBe('validation'));

  test('>= and <= parse numbers when possible', () => {
    expect(parsePropFilter('k>=3')).toEqual({ key: 'k', op: 'ge', value: 3, raw: '3' });
    expect(parsePropFilter('k<=2.5')).toEqual({ key: 'k', op: 'le', value: 2.5, raw: '2.5' });
    expect(parsePropFilter('k>=medium')).toEqual({
      key: 'k',
      op: 'ge',
      value: 'medium',
      raw: 'medium',
    });
    expect(parsePropFilter('k>=')).toEqual({ key: 'k', op: 'ge', value: '', raw: '' });
    expect(parsePropFilter('k>=1e999')).toEqual({
      key: 'k',
      op: 'ge',
      value: '1e999',
      raw: '1e999',
    });
  });

  test('invalid expressions are validation errors', () => {
    expect(catchErr(() => parsePropFilter('K=1')).code).toBe('validation');
    expect(catchErr(() => parsePropFilter('k')).code).toBe('validation');
  });
});

describe('ordered enums with number-like values', () => {
  const levels = cfg({
    props: {
      level: { type: 'enum', values: ['03', '02', '01'], ordered: true, description: 'x' },
    },
  });
  const issueWith = (level: string) => ({ level });

  test('compare by position in values, not as numbers', () => {
    expect(propMatches(issueWith('02'), parsePropFilter('level>=01'), levels)).toBe(true);
    expect(propMatches(issueWith('02'), parsePropFilter('level>=03'), levels)).toBe(false);
    expect(propMatches(issueWith('02'), parsePropFilter('level<=03'), levels)).toBe(true);
    expect(propMatches(issueWith('03'), parsePropFilter('level<=01'), levels)).toBe(false);
  });

  test('the filter keeps the raw text', () => {
    expect(parsePropFilter('level>=01')).toEqual({ key: 'level', op: 'ge', value: 1, raw: '01' });
    checkPropFilter(parsePropFilter('level>=01'), levels);
  });
});

describe('range filter messages', () => {
  test('quote the raw value', () => {
    const levels = cfg({
      props: { level: { type: 'enum', values: ['03', '02'], ordered: false, description: 'x' } },
    });
    expect(catchErr(() => checkPropFilter(parsePropFilter('level>=01'), levels)).message).toContain(
      'level>=01',
    );
  });
});

describe('propMatches', () => {
  test('ordered enum range filter', () => {
    const ge = parsePropFilter('severity>=medium');
    const le = parsePropFilter('severity<=medium');
    const vals = ['critical', 'medium', 'low', 'bogus'];
    expect(vals.map((v) => propMatches({ severity: v }, ge, config))).toEqual([
      true,
      true,
      false,
      false,
    ]);
    expect(vals.map((v) => propMatches({ severity: v }, le, config))).toEqual([
      false,
      true,
      true,
      false,
    ]);
  });

  test('numeric range on declared and undeclared keys; non-numbers never match', () => {
    const ge = parsePropFilter('estimate_h>=4');
    expect([3, 4, 5, '5', true].map((v) => propMatches({ estimate_h: v }, ge, config))).toEqual([
      false,
      true,
      true,
      false,
      false,
    ]);
    const le = parsePropFilter('free<=2');
    expect([1, 2, 3, 'x'].map((v) => propMatches({ free: v }, le, config))).toEqual([
      true,
      true,
      false,
      false,
    ]);
  });

  test('a range filter with a non-numeric value never matches an undeclared key', () =>
    expect(propMatches({ free: 5 }, parsePropFilter('free>=x'), config)).toBe(false));

  test('missing props never match a range, eq or has filter', () => {
    expect(propMatches(undefined, parsePropFilter('estimate_h>=1'), config)).toBe(false);
    expect(propMatches({}, parsePropFilter('k=a'), config)).toBe(false);
    expect(propMatches(undefined, hasK, config)).toBe(false);
  });

  test('eq compares the JSON form, strings exactly', () => {
    const f = parsePropFilter('estimate_h=4');
    expect([4, '4', 4.5].map((v) => propMatches({ estimate_h: v }, f, config))).toEqual([
      true,
      true,
      false,
    ]);
    expect(propMatches({ k: 'a' }, parsePropFilter('k=A'), config)).toBe(false);
    expect(propMatches({ k: true }, parsePropFilter('k=true'), config)).toBe(true);
  });

  test('k=a,b matches one of the values', () => {
    const f = parsePropFilter('k=a,b');
    expect(['a', 'b', 'c'].map((v) => propMatches({ k: v }, f, config))).toEqual([
      true,
      true,
      false,
    ]);
  });

  test('a comma inside a value needs the JSON form', () => {
    const f = parsePropFilter('k:="a,b"');
    expect(propMatches({ k: 'a,b' }, f, config)).toBe(true);
    expect(propMatches({ k: 'a' }, f, config)).toBe(false);
  });

  test('a := filter compares structurally', () => {
    const f = parsePropFilter('k:={"a":[1,2],"b":true}');
    expect(propMatches({ k: { b: true, a: [1, 2] } }, f, config)).toBe(true);
    expect(propMatches({ k: { a: [1, 2] } }, f, config)).toBe(false);
    expect(propMatches({ k: { a: [1, 3], b: true } }, f, config)).toBe(false);
    expect(propMatches({ k: [1] }, parsePropFilter('k:={"0":1}'), config)).toBe(false);
    expect(propMatches({ k: 4 }, parsePropFilter('k:=4'), config)).toBe(true);
    expect(propMatches({ k: '4' }, parsePropFilter('k:=4'), config)).toBe(false);
    expect(propMatches({ k: [1, 2] }, parsePropFilter('k:=[1,2]'), config)).toBe(true);
    expect(propMatches({ k: [1, 2] }, parsePropFilter('k:=[1,2,3]'), config)).toBe(false);
  });

  test('a := string filter matches only the string, a := number only the number', () => {
    const str = parsePropFilter('k:="4"');
    expect([propMatches({ k: '4' }, str, config), propMatches({ k: 4 }, str, config)]).toEqual([
      true,
      false,
    ]);
    const num = parsePropFilter('k:=4');
    expect([propMatches({ k: 4 }, num, config), propMatches({ k: '4' }, num, config)]).toEqual([
      true,
      false,
    ]);
  });

  test('a := array filter respects element order', () => {
    const f = parsePropFilter('k:=["a","b"]');
    expect(propMatches({ k: ['a', 'b'] }, f, config)).toBe(true);
    expect(propMatches({ k: ['b', 'a'] }, f, config)).toBe(false);
  });

  test('a := object filter ignores key order', () => {
    const f = parsePropFilter('k:={"x":1,"y":2}');
    expect(propMatches({ k: { y: 2, x: 1 } }, f, config)).toBe(true);
    expect(propMatches({ k: { x: 1 } }, f, config)).toBe(false);
  });

  test('has matches a present key', () => {
    expect(propMatches({ k: 0 }, hasK, config)).toBe(true);
    expect(propMatches({ j: 0 }, hasK, config)).toBe(false);
  });
});

describe('checkPropFilter', () => {
  test('rejects >= on an unordered enum', () =>
    expect(catchErr(() => checkPropFilter(parsePropFilter('area>=a'), config)).code).toBe(
      'validation',
    ));

  test('rejects ranges on string, boolean and json declarations', () => {
    for (const key of ['note', 'done_flag', 'blob'])
      expect(catchErr(() => checkPropFilter(parsePropFilter(`${key}>=1`), config)).code).toBe(
        'validation',
      );
  });

  test('rejects an ordered enum range with an unknown value', () =>
    expect(catchErr(() => checkPropFilter(parsePropFilter('severity>=urgent'), config)).code).toBe(
      'validation',
    ));

  test('rejects a non-numeric value on numeric and undeclared keys', () => {
    expect(catchErr(() => checkPropFilter(parsePropFilter('points>=x'), config)).code).toBe(
      'validation',
    );
    expect(catchErr(() => checkPropFilter(parsePropFilter('free>=x'), config)).code).toBe(
      'validation',
    );
  });

  test('accepts valid range, eq and has filters', () => {
    for (const e of ['severity>=medium', 'points<=3', 'estimate_h>=1.5', 'free>=2', 'k=a'])
      expect(() => checkPropFilter(parsePropFilter(e), config)).not.toThrow();
    expect(() => checkPropFilter(hasK, config)).not.toThrow();
  });
});

describe('propViolations', () => {
  test('reports an issue whose value no longer fits a tightened declaration', () => {
    const tightened = cfg({
      props: {
        severity: {
          type: 'enum',
          values: ['high', 'medium', 'low'],
          ordered: true,
          description: 'Schwere',
        },
      },
    });
    const s = snap({
      config: tightened,
      issues: [
        { id: I(2), props: { severity: 'critical', other: 1 } },
        { id: I(1), props: { severity: 'low' } },
      ],
    });
    const found = propViolations(s);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ id: I(2), key: 'severity' });
    expect(found[0]?.message).toContain('severity');
  });

  test('props_strict reports undeclared keys, ordered by id then key', () => {
    const s = snap({
      config: { props_strict: true },
      issues: [{ id: I(2), props: { b: 1, a: 1 } }, { id: I(1), props: { z: 1 } }, { id: I(3) }],
    });
    expect(propViolations(s).map((v) => `${v.id}:${v.key}`)).toEqual([
      `${I(1)}:z`,
      `${I(2)}:a`,
      `${I(2)}:b`,
    ]);
  });
});

describe('props.declare', () => {
  const NOW = '2026-11-29T08:00:00Z';
  const ctx = (actor = 'spw'): ApplyContext => ({ actor, now: NOW });
  const SKIP: PropDeclaration = { type: 'boolean', description: 'Issue nicht anfassen' };
  const ROUND: PropDeclaration = { type: 'integer', description: 'Zähler' };
  const declare = (props: Record<string, PropDeclaration>): Operation => ({
    op: 'props.declare',
    props,
  });
  const TEXT = [
    '{',
    '  // keep me',
    '  "version": 1,',
    '  "name": "acme",',
    '  "id_prefix": "bk",',
    '  "admins": ["spw"]',
    '}',
    '',
  ].join('\n');
  const configFile = (r: { changes: { path: string; content: unknown }[] }) => {
    const change = r.changes.find((c) => c.path === BACKLOG_CONFIG);
    if (typeof change?.content !== 'string') throw new Error('backlog.jsonc nicht geschrieben');
    return change.content;
  };
  const declared = (props: Record<string, PropDeclaration>): BacklogSnapshot =>
    snap({ config: { props } });

  test('props.declare adds undeclared keys and keeps comments', () => {
    const s: BacklogSnapshot = { ...snap(), configText: TEXT };
    const r = applyOperation(s, declare({ 'backstube.skip': SKIP }), ctx());
    expect(r.noop).toBe(false);
    expect(r.changes.map((c) => c.path)).toEqual([BACKLOG_CONFIG]);
    const text = configFile(r);
    expect(text).toContain('// keep me');
    expect(BacklogConfigSchema.parse(readJsonc(text, BACKLOG_CONFIG)).props).toEqual({
      'backstube.skip': SKIP,
    });
    expect(r.snapshot.config.props).toEqual({ 'backstube.skip': SKIP });
    expect(r.snapshot.configText).toBe(text);
    expect(r.recorded).toEqual(declare({ 'backstube.skip': SKIP }));
  });

  /** Text, den `after` gegenüber `before` an genau einer Stelle einfügt; sonst `undefined`. */
  const insertionOf = (before: string, after: string): string | undefined => {
    let head = 0;
    while (head < before.length && before[head] === after[head]) head++;
    const inserted = after.slice(head, head + after.length - before.length);
    return before.slice(0, head) + inserted + before.slice(head) === after ? inserted : undefined;
  };

  test.each([
    ['a one-line array neighbour', TEXT.replace('["spw"]', '["spw", "bob"]')],
    [
      'a one-line declaration in props',
      TEXT.replace(
        '"admins": ["spw"]',
        '"admins": ["spw"],\n  "props": { "note": { "type": "string", "description": "n" } }',
      ),
    ],
    ['a tab-indented file', TEXT.replace(/^ {2}/gm, '\t')],
  ])('props.declare keeps %s byte-identical outside the new key', (_, text) => {
    const r = applyOperation(
      { ...snap(), configText: text },
      declare({ 'backstube.skip': SKIP }),
      ctx(),
    );
    const after = configFile(r);
    const inserted = insertionOf(text, after);
    expect(inserted).toContain('"backstube.skip"');
    expect(inserted).not.toMatch(text.includes('\t') ? /\n +/ : /\t/);
    expect(BacklogConfigSchema.parse(readJsonc(after, BACKLOG_CONFIG)).props).toMatchObject({
      'backstube.skip': SKIP,
    });
  });

  test('props.declare records only the keys it adds', () => {
    const s = declared({ 'backstube.skip': SKIP });
    const r = applyOperation(
      s,
      declare({ 'backstube.skip': SKIP, 'backstube.round': ROUND }),
      ctx(),
    );
    expect(r.recorded).toEqual(declare({ 'backstube.round': ROUND }));
    expect(r.snapshot.config.props).toEqual({ 'backstube.skip': SKIP, 'backstube.round': ROUND });
  });

  test('props.declare needs the text of backlog.jsonc in the snapshot', () => {
    const { configText: _, ...bare } = snap();
    const err = catchErr(() => applyOperation(bare, declare({ 'backstube.skip': SKIP }), ctx()));
    expect(err.code).toBe('unexpected');
  });

  test('props.declare is a no-op for an identical declaration', () => {
    const r = applyOperation(
      declared({ 'backstube.skip': SKIP }),
      declare({ 'backstube.skip': SKIP }),
      ctx(),
    );
    expect(r.noop).toBe(true);
    expect(r.changes).toEqual([]);
  });

  test('props.declare rejects a different declaration', () => {
    const s = declared({ 'backstube.skip': { ...SKIP, description: 'anders' } });
    const err = catchErr(() =>
      applyOperation(s, declare({ 'backstube.round': ROUND, 'backstube.skip': SKIP }), ctx()),
    );
    expect(err.code).toBe('conflict');
    expect(err.details).toEqual({ reason: 'exists', ids: ['backstube.skip'] });
    expect(err.message).toContain('backstube.skip');
  });

  test('props.declare requires an admin', () => {
    const err = catchErr(() =>
      applyOperation(snap(), declare({ 'backstube.skip': SKIP }), ctx('alice')),
    );
    expect(reasonOf(err)).toBe('policy');
    expect(err.message).toContain('alice');
  });

  test('props.declare without new keys needs no admin', () => {
    const r = applyOperation(
      declared({ 'backstube.skip': SKIP }),
      declare({ 'backstube.skip': SKIP }),
      ctx('alice'),
    );
    expect(r.noop).toBe(true);
  });

  test('later operations of the same batch see the new declaration', () => {
    const s = snap({ issues: [{ id: I(1) }] });
    const err = catchErr(() =>
      applyBatch(
        s,
        [
          declare({ 'backstube.round': ROUND }),
          { op: 'issue.edit', id: I(1), props: { 'backstube.round': { from: null, to: 'x' } } },
        ],
        ctx(),
      ),
    );
    expect(reasonOf(err)).toBe('prop');
  });

  test('replay of props.declare after a concurrent identical declaration is a no-op', () => {
    const base = snap();
    const local = applyOperation(base, declare({ 'backstube.skip': SKIP }), ctx());
    const remote = applyOperation(base, declare({ 'backstube.skip': SKIP }), ctx());
    expect(applyOperation(remote.snapshot, local.recorded, ctx()).noop).toBe(true);
  });

  test('replay of props.declare after a different declaration lands in conflicts', () => {
    const base = snap();
    const local = applyOperation(base, declare({ 'backstube.skip': SKIP }), ctx());
    const remote = applyOperation(
      base,
      declare({ 'backstube.skip': { ...SKIP, description: 'x' } }),
      ctx(),
    );
    const err = catchErr(() => applyOperation(remote.snapshot, local.recorded, ctx()));
    expect(isViolation(err)).toBe(true);
    expect(err.code).toBe('conflict');
    expect(taintKeys([local.recorded], [])).toEqual(['config.props.backstube.skip']);
  });
});
