import type { Action, Rule } from '../actions.ts';
import { backstubeView } from '../workflows.ts';
import { busyIdentities, dispatchPaused, reservedSlots } from './shared.ts';

/**
 * Regel 3.2 aus `backstube.md §2.9.3`: dann neu anfangen. Je Slot ohne Session, ohne geplanten
 * Start und ohne eigenes Issue, das ihn noch braucht, ein `claim` über alle aktiven Aufträge in
 * ID-Reihenfolge. Ein Slot braucht ihn noch für ein gehaltenes `in_progress`-Issue und für ein
 * Issue, das dieser Tick fortsetzt; `backe next` lieferte sonst das eigene Issue zuerst
 * (`backe.md §2.22`). Ausgenommen sind Issues mit `backstube.skip` und
 * auf Phase `close` und, solange die Notbremse ihr Repo pausiert, Issues dieses Repos
 * (`backstube.md §2.6.5`); ist alles pausiert, claimt kein Slot.
 */
export const claim: Rule = (s, p) => {
  if (s.paused.all) return [];
  const orders = s.orders
    .filter((o) => o.state === 'active')
    .map((o) => o.id)
    .sort((a, b) => a - b);
  if (orders.length === 0) return [];
  const busy = busyIdentities(s, p.planned);
  const reserved = reservedSlots(s, p.planned);
  const exclude: string[] = [];
  for (const [id, issue] of s.issues) {
    const view = backstubeView(issue);
    if (view.skip || view.phase === 'close' || dispatchPaused(s, issue, p)) exclude.push(id);
  }
  exclude.sort();
  return p.cfg.slots
    .filter((slot) => !busy.has(slot) && !reserved.has(slot))
    .map((slot): Action => ({ rule: '3.2', kind: 'claim', slot, orders, exclude: [...exclude] }));
};
