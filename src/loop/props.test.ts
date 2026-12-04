import { describe, expect, it } from 'vitest';
import { type PropDeclaration, PropDeclarationSchema } from '../core/schemas.ts';
import { BACKSTUBE_PROPS } from './props.ts';

const ENUMS: Record<string, string[]> = {
  'backstube.status': ['running', 'waiting', 'done', 'failed', 'stalled'],
  'backstube.target': ['default', 'sprint'],
  'backstube.gate': ['none', 'plan'],
  'backstube.route': ['answered', 'escalated', 'invalid'],
};

const TYPES: Record<string, string> = {
  'backstube.choices': 'json',
  'backstube.attempts': 'integer',
  'backstube.round': 'integer',
  'backstube.predecided': 'integer',
  'backstube.skip': 'boolean',
  'backstube.vetoed': 'boolean',
  'decision.options': 'json',
};

const KEYS = [
  'workflow',
  'phase',
  'harness',
  'choices',
  'plan',
  'proposal',
  'repo',
  'dir',
  'status',
  'attempts',
  'round',
  'session',
  'target',
  'pr',
  'gate',
  'skip',
  'predecided',
  'asked_by',
  'route',
  'vetoed',
]
  .map((k) => `backstube.${k}`)
  .concat(['decision.options', 'decision.recommended', 'decision.chosen']);

describe('BACKSTUBE_PROPS', () => {
  it('declares every property of backstube.md §2.4', () => {
    expect(Object.keys(BACKSTUBE_PROPS).sort()).toEqual([...KEYS].sort());
    for (const [key, decl] of Object.entries(BACKSTUBE_PROPS)) {
      const values = ENUMS[key];
      expect(decl.type, key).toBe(values ? 'enum' : (TYPES[key] ?? 'string'));
      expect(decl.values, key).toEqual(values);
      expect(decl.description, key).toMatch(/^[\x20-\x7e]+$/);
      expect(PropDeclarationSchema.safeParse(decl).success, key).toBe(true);
    }
  });

  it('is frozen down to the enum values, so no consumer can change the shared declarations', () => {
    const status = BACKSTUBE_PROPS['backstube.status'] as PropDeclaration;
    expect(() => status.values?.push('x')).toThrow(TypeError);
    expect(() => {
      status.description = 'x';
    }).toThrow(TypeError);
    expect(() => {
      (BACKSTUBE_PROPS as Record<string, PropDeclaration>)['backstube.x'] = status;
    }).toThrow(TypeError);
    expect(status.values).toEqual(ENUMS['backstube.status']);
  });
});
