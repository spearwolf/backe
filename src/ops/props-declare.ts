/**
 * `props.declare` (backe.md §2.24): ergänzt Deklarationen in `backlog.jsonc`, nur für Admins.
 * Gleich deklarierte Keys bleiben, anders deklarierte sind ein Konflikt; Verschärfen und
 * Entfernen bleiben Hand-Edits.
 */

import { sameValue } from '../core/same-value.ts';
import type { PropDeclaration } from '../core/schemas.ts';
import { isAdmin } from './admin.ts';
import type { Draft } from './draft.ts';
import { violation } from './invariants.ts';
import type { OpOf } from './operation.ts';
import { m } from './props-declare.messages.ts';

/**
 * Trägt die noch nicht deklarierten Keys ein und gibt die Operation mit genau diesen zurück. Erst
 * fallen anders deklarierte Keys auf (`exists`), dann fehlende Admin-Rechte (`policy`) — Letzteres
 * nur, wenn wirklich ein Key neu ist: Ohne neue Keys ändert sich `.backe/**` nicht.
 */
export function propsDeclare(d: Draft, op: OpOf<'props.declare'>): OpOf<'props.declare'> {
  const declared = d.config.props;
  const added = new Map<string, PropDeclaration>();
  for (const [key, decl] of Object.entries(op.props)) {
    if (!Object.hasOwn(declared, key)) {
      added.set(key, decl);
    } else if (!sameValue(declared[key], decl)) {
      throw violation('exists', m.declaredDifferently(key), {
        ids: [key],
        hint: m.declaredDifferentlyHint,
      });
    }
  }
  if (added.size === 0) return op;
  const { actor } = d.ctx;
  if (!isAdmin(d.config, actor, d.findEntity('user', actor)?.data)) {
    throw violation('policy', m.adminsOnly(actor));
  }
  for (const [key, decl] of added) d.declareProp(key, decl);
  return { ...op, props: Object.fromEntries(added) };
}
