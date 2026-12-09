import { describe, expect, it, test } from 'vitest';
import { DecisionOptionsSchema } from '../core/decision.ts';
import {
  approvalBody,
  approvalOptions,
  approvalTitle,
  closeComment,
  closePartStoppedText,
  docsChangesText,
  docsWithoutPartsText,
  escalationOptions,
  holdText,
  splitApprovalBody,
  splitApprovalOptions,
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

  test('the decision asks, names the trigger and offers approve and decline with their consequence', () => {
    expect(approvalTitle(PATH)).toBe(`Approve proposal ${PATH}?`);
    expect(approvalBody('ab-1', PATH, 'entwurf')).toBe(
      `**Question:** May ab-1 start on ${PATH}?\n\n**Trigger:** ${PATH} has status 'entwurf' in the target branch. A draft is not binding yet, so the Backstube asks before the first session of ab-1.`,
    );
    expect(approvalOptions('ab-1')).toEqual([
      {
        key: 'approve',
        title: 'Approve the proposal',
        consequence:
          "The Backstube sets the Status line to 'spezifiziert' in the branch of ab-1 and starts it; the merge brings the change into the target branch.",
      },
      {
        key: 'decline',
        title: 'Leave it unapproved',
        consequence: 'ab-1 waits on hold; resuming it asks again.',
      },
    ]);
    expect(DecisionOptionsSchema.safeParse(approvalOptions('ab-1')).success).toBe(true);
  });

  test('escalations offer continue and hold, split approvals approve, revise and cancel', () => {
    expect(escalationOptions('ab-1').map((o) => o.key)).toEqual(['continue', 'hold']);
    expect(splitApprovalOptions('ab-1').map((o) => o.key)).toEqual(['approve', 'revise', 'cancel']);
    expect(DecisionOptionsSchema.safeParse(escalationOptions('ab-1')).success).toBe(true);
    expect(DecisionOptionsSchema.safeParse(splitApprovalOptions('ab-1')).success).toBe(true);
  });

  test('the hint of revise goes into the reason of the answer (rueckfragen.md §2.11.4)', () => {
    const revise = splitApprovalOptions('ab-1').find((o) => o.key === 'revise');
    expect(revise?.consequence).toBe(
      'Give your hint as the reason of the answer; ab-1 returns to the phase that wrote the manifest.',
    );
    const body = splitApprovalBody({ issue: 'ab-1', source: 'plans', parts: [] });
    expect(body).not.toContain('decision.chosen');
    expect(body).toContain(
      '- revise: send it back; give your hint as the reason of the answer, and ab-1 returns to the phase that wrote the manifest.',
    );
    expect(body).toContain(
      'Answer: backe issue decide with approve, revise or cancel; a hint goes into --reason.',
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
