import { describe, expect, it, test } from 'vitest';
import {
  approvalBody,
  approvalTitle,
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

describe('approval of a draft proposal (backstube.md §2.5.7)', () => {
  const PATH = 'docs/proposals/loyalty.md';

  test('the decision says what done does and how to leave the proposal unapproved', () => {
    expect(approvalTitle(PATH)).toBe(`Approve proposal ${PATH}?`);
    expect(approvalBody('ab-1', PATH, 'entwurf')).toBe(
      `ab-1 implements ${PATH}, which has status 'entwurf' in the target branch. Mark this decision done to approve it: the Backstube sets its Status line to 'spezifiziert' in the branch of ab-1 and starts; the merge brings it into the target branch. To leave the proposal unapproved, cancel this decision; ab-1 then waits on hold.`,
    );
  });

  test('the preview announces the approval, a declined one says how to ask again', () => {
    expect(
      holdText({ code: 'proposal_not_specified', detail: { path: PATH, status: 'entwurf' } }),
    ).toBe(
      `Proposal '${PATH}' has status 'entwurf' in the target branch; before the first start the Backstube asks the human to approve it`,
    );
    expect(holdText({ code: 'proposal_declined', detail: { path: PATH, decision: 'ab-2' } })).toBe(
      `Proposal '${PATH}' was not approved (ab-2). Resume this issue to ask again.`,
    );
  });
});
