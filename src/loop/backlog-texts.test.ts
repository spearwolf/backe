import { describe, expect, it, test } from 'vitest';
import {
  closeComment,
  closePartStoppedText,
  docsChangesText,
  docsWithoutPartsText,
  holdText,
} from './backlog-texts.ts';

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

  it('docsWithoutPartsText nennt die Schritte, die nach dem Fortsetzen weiterführen', () => {
    const t = docsWithoutPartsText('abc1234');
    expect(t).toContain('Docs merged as abc1234');
    expect(t).toContain('add sub-issues and resume this issue');
    expect(t).toContain(
      'set backstube.phase to a phase before review and merge, such as plan or build, and resume this issue',
    );
    expect(t).toContain('close it by hand');
  });

  it('docsChangesText verlangt Phase review und Fortsetzen, ein bloßes Fortsetzen hält erneut', () => {
    const t = docsChangesText('build');
    expect(t).toContain("phase 'build' after changes");
    expect(t).toContain(
      'Fix the docs in the branch, then set backstube.phase to review and resume this issue; or cancel the issue.',
    );
    expect(t).toContain('Resuming it as it is holds it again');
  });
});

describe('hold at the proposal gate (backstube.md §2.5.7)', () => {
  test('names what the human does: the Status line, a push, then resume', () => {
    expect(
      holdText({
        code: 'proposal_not_specified',
        detail: { path: 'docs/proposals/loyalty.md', status: 'entwurf' },
      }),
    ).toBe(
      "Proposal 'docs/proposals/loyalty.md' has status 'entwurf' in the target branch. A comment or a claim does not change that: set its Status line to 'spezifiziert', push it to the target branch, then resume this issue (backe issue resume).",
    );
  });
});
