import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    issueExists: (id: string) => `Issue ${id} already exists`,
    notSet: 'not set',
    fieldMismatch: (id: string, field: string, current: string, expected: string) =>
      `${id}: ${field} is ${current}, expected ${expected}`,
    blockedByOnlyWhenBlocked: (id: string, state: string) =>
      `${id}: blocked_by can only be changed in state 'blocked', state is '${state}'`,
    blockedNeedsBlocker: (id: string) => `${id}: a blocked issue needs at least one blocker`,
    resumeHint: (id: string) => `To lift the block: backe issue resume ${id}`,
    bodyChanged: (id: string) => `${id}: body has been changed in the meantime`,
    decisionOnlyOnDecision: (id: string) => `${id}: only a decision has a decision field`,
    decisionAnswered: (id: string) =>
      `${id}: the decision is answered and can no longer be changed; reopen it first`,
    decisionCreateHint: 'A decision starts in todo and is answered with: backe issue decide <id>',
    decisionStateOnCreate: (state: string) => `a new decision starts in todo, not in ${state}`,
  },
  de: {
    issueExists: (id: string) => `Issue ${id} existiert bereits`,
    notSet: 'nicht gesetzt',
    fieldMismatch: (id: string, field: string, current: string, expected: string) =>
      `${id}: ${field} ist ${current}, erwartet ${expected}`,
    blockedByOnlyWhenBlocked: (id: string, state: string) =>
      `${id}: blocked_by ist nur im State »blocked« änderbar, State ist »${state}«`,
    blockedNeedsBlocker: (id: string) =>
      `${id}: ein blockiertes Issue braucht mindestens einen Blocker`,
    resumeHint: (id: string) => `Zum Aufheben der Blockade: backe issue resume ${id}`,
    bodyChanged: (id: string) => `${id}: Body wurde inzwischen geändert`,
    decisionOnlyOnDecision: (id: string) => `${id}: nur eine Entscheidung hat ein Feld decision`,
    decisionAnswered: (id: string) =>
      `${id}: die Entscheidung ist beantwortet und nicht mehr änderbar; erst reopen`,
    decisionCreateHint:
      'Eine Entscheidung beginnt in todo und wird beantwortet mit: backe issue decide <id>',
    decisionStateOnCreate: (state: string) =>
      `eine neue Entscheidung beginnt in todo, nicht in ${state}`,
  },
});
