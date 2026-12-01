import { describe, expect, it } from 'vitest';
import {
  closeComment,
  closePartStoppedText,
  mergeApprovalBody,
  mergeApprovalTitle,
  mergeHeldText,
} from './backlog-texts.ts';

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

describe('Abschluss eines aufgeteilten Issues', () => {
  it('closeComment nennt je Teil ID, Titel und Merge-Commit oder dessen Fehlen', () => {
    const t = closeComment([
      { id: 'bck-1', title: 'First', repo: 'webapp', sha: '3e1f9a2' },
      { id: 'bck-2', title: 'Second' },
    ]);
    expect(t).toContain('- bck-1 First: merge commit webapp@3e1f9a2');
    expect(t).toContain('- bck-2 Second: no merge commit recorded');
  });

  it('closePartStoppedText nennt Teil und State', () => {
    expect(closePartStoppedText('bck-3', 'cancelled')).toContain('bck-3 is cancelled');
  });

  it('closePartStoppedText nennt die echten Auswege statt eines Fortsetzens, das wieder hält', () => {
    const t = closePartStoppedText('bck-3', 'cancelled');
    expect(t).toContain('Reopen bck-3');
    expect(t).toContain('close this issue by hand');
    expect(t).not.toMatch(/resume it/);
  });
});
