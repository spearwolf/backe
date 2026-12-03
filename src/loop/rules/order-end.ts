import type { Action, Rule } from '../actions.ts';
import { hangingHash, orderEnd } from '../order-end.ts';

/**
 * Regel 2.11 aus `backstube.md §2.9.3`: Ende eines Auftrags (§2.3.3). Ein fertiger Auftrag bekommt
 * `finish_order`. Ein hängender geht auf `stuck`; gemeldet wird nur eine Menge, deren Hash nicht in
 * `stuck_seen` steht. Ein Auftrag auf `stuck`, der wieder läuft, geht auf `active` zurück.
 */
export const orderEnds: Rule = (s, p) => {
  const out: Action[] = [];
  for (const order of s.orders) {
    if (order.state !== 'active' && order.state !== 'stuck') continue;
    const end = orderEnd(s, p.cfg, p.touched, order.id);
    if (end.kind === 'finished') {
      const scope = s.orderIssues.get(order.id) ?? [];
      out.push({ rule: '2.11', kind: 'finish_order', order: order.id, scope: [...scope].sort() });
    } else if (end.kind === 'stuck') {
      const hash = hangingHash(end.hanging);
      const fresh = s.stuckSeen.get(order.id) !== hash;
      if (!fresh && order.state === 'stuck') continue;
      out.push({
        rule: '2.11',
        kind: 'order_stuck',
        order: order.id,
        hanging: end.hanging,
        hash,
        notify: fresh,
      });
    } else if (order.state === 'stuck') {
      out.push({ rule: '2.11', kind: 'order_active', order: order.id });
    }
  }
  return out;
};
