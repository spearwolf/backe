import { describe, expect, it } from 'vitest';
import { mergeApprovalBody, mergeApprovalTitle, mergeHeldText } from './backlog-texts.ts';

describe('Merge-Freigabe', () => {
  it('Titel nennt das Issue', () => {
    expect(mergeApprovalTitle('bck-1')).toBe('Merge bck-1?');
  });

  it('manual: keine Pfade, keine Empfehlung, beide Optionen', () => {
    const b = mergeApprovalBody({ issue: 'bck-1', manual: true });
    expect(b).toContain('backstube.merge: manual');
    expect(b).toContain('- merge: ');
    expect(b).toContain('- hold: ');
    expect(b).not.toContain('recommended');
    expect(b).not.toContain('Tipping point');
    expect(b).toContain('decision.chosen');
  });

  it('Pfad-Gate: listet Pfade, empfiehlt merge bei erwarteten Pfaden, Kipp-Punkt', () => {
    const b = mergeApprovalBody({
      issue: 'bck-1',
      manual: false,
      paths: ['a/x.sql', 'pnpm-lock.yaml'],
    });
    expect(b).toContain('- a/x.sql\n- pnpm-lock.yaml');
    expect(b).toContain('- merge (recommended if the listed paths look intended)');
    expect(b).toContain('Tipping point');
  });

  it('Pfad-Gate ohne paths bleibt robust', () => {
    expect(mergeApprovalBody({ issue: 'bck-1', manual: false })).toContain('gated paths');
  });

  it('mergeHeldText nennt Issue und Entscheidung', () => {
    const t = mergeHeldText('bck-1', 'bck-2');
    expect(t).toContain('bck-1');
    expect(t).toContain('bck-2');
    expect(t).toContain('on_hold');
  });
});
