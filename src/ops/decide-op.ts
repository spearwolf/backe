/**
 * `issue.decide` (rueckfragen.md §2.11.3): eine Entscheidung in `todo` oder `on_hold` beantworten.
 * `done` erreicht eine Entscheidung nur hierüber; `planTransition` verweigert es bewusst.
 */

import { sameValue } from '../core/same-value.ts';
import type { Answer } from '../core/schemas.ts';
import { m } from './decide-op.messages.ts';
import type { Draft } from './draft.ts';
import { violation } from './invariants.ts';
import type { OpOf } from './operation.ts';

/** `chosen` in der Reihenfolge der Optionen; unbekannte Keys bleiben hinten, das Schema meldet sie. */
function inOptionOrder(chosen: Answer['chosen'], keys: readonly string[]): Answer['chosen'] {
  if (!Array.isArray(chosen)) return chosen;
  const rank = (key: string) => {
    const i = keys.indexOf(key);
    return i < 0 ? keys.length : i;
  };
  return chosen.toSorted((a, b) => rank(a) - rank(b));
}

export function issueDecide(d: Draft, op: OpOf<'issue.decide'>): OpOf<'issue.decide'> {
  const cur = d.issue(op.id).data;
  if (cur.type !== 'decision' || cur.decision === undefined) {
    throw violation('schema', m.notDecision(op.id), { ids: [op.id] });
  }
  const { chosen, own, reason } = op.answer;
  const at = op.answer.at ?? d.ctx.now;
  const normalized = inOptionOrder(
    chosen,
    cur.decision.options.map((o) => o.key),
  );
  const recorded: OpOf<'issue.decide'> = {
    ...op,
    answer: { ...op.answer, at, ...(normalized === undefined ? {} : { chosen: normalized }) },
  };

  if (cur.state === 'done') {
    // Replay: dieselbe Wahl ist erledigt, eine andere ein Konflikt statt einer überschriebenen Antwort.
    const same = sameValue(cur.answer?.chosen, normalized) && sameValue(cur.answer?.own, own);
    if (same) return recorded;
    throw violation('precondition', m.answeredDifferently(op.id), { ids: [op.id] });
  }
  if (cur.state !== 'todo' && cur.state !== 'on_hold') {
    throw violation('transition', m.notDecidable(op.id, cur.state), {
      ids: [op.id],
      hint: m.reopenHint(op.id),
    });
  }

  d.putIssue(op.id, {
    ...cur,
    state: 'done',
    paused_from: undefined,
    blocked_by: undefined,
    answer: {
      ...(normalized === undefined ? {} : { chosen: normalized }),
      ...(own === undefined ? {} : { own }),
      by: d.ctx.actor,
      ...(reason === undefined ? {} : { reason }),
      at,
    },
  });
  return recorded;
}
