import { setLocale } from '../i18n/locale.ts';
import type { EscalationReason } from './actions.ts';
import { m as notifyText } from './notify.messages.ts';

const REASONS: EscalationReason[] = [
  'attempts',
  'review_rounds',
  'integrate_rounds',
  'repeated',
  'oscillation',
];

describe('escalated (backstube.md §2.3.4)', () => {
  afterEach(() => setLocale('de'));

  test('names the reason in English words, not as a code', () => {
    setLocale('en');
    expect(REASONS.map((r) => notifyText.escalated('bck-0000a', 'Fix it', r))).toEqual([
      'bck-0000a »Fix it« is stuck (the phase failed too often) and needs a decision',
      'bck-0000a »Fix it« is stuck (too many review rounds) and needs a decision',
      'bck-0000a »Fix it« is stuck (too many integrate rounds) and needs a decision',
      'bck-0000a »Fix it« is stuck (the same error as the round before) and needs a decision',
      'bck-0000a »Fix it« is stuck (an error of an earlier round came back) and needs a decision',
    ]);
  });

  test('names the reason in German', () => {
    expect(REASONS.map((r) => notifyText.escalated('bck-0000a', 'Fix it', r))).toEqual([
      'bck-0000a »Fix it« kommt nicht weiter (die Phase ist zu oft gescheitert) und braucht eine Entscheidung',
      'bck-0000a »Fix it« kommt nicht weiter (zu viele Review-Runden) und braucht eine Entscheidung',
      'bck-0000a »Fix it« kommt nicht weiter (zu viele Integrate-Runden) und braucht eine Entscheidung',
      'bck-0000a »Fix it« kommt nicht weiter (derselbe Fehler wie in der Runde davor) und braucht eine Entscheidung',
      'bck-0000a »Fix it« kommt nicht weiter (ein Fehler einer früheren Runde ist zurück) und braucht eine Entscheidung',
    ]);
  });
});

describe('stuck (backstube.md §2.3.4)', () => {
  test('names an issue hanging at the allowlist with the rejected requests', () => {
    const hanging = [
      {
        issue: 'bck-0000a',
        title: 'Fix it',
        kind: 'allowlist' as const,
        reason: 'Rejected by the allowlist: npm test',
        on: ['npm test'],
      },
    ];
    expect(notifyText.stuck({ kind: 'sprint', ref: 's1' }, hanging)).toContain(
      '- bck-0000a »Fix it« (die Allowlist lehnt npm test ab)',
    );
  });
});
