/**
 * Properties per Operation deklarieren (backe.md §2.24): `props.declare` als eigener Write. Eine
 * CLI gibt es dafür nicht; Aufrufer ist die Einrichtung der Backstube (`backstube.md` §2.3.2).
 */
import type { ResolvedContext } from '../context/resolve.ts';
import type { PropDeclaration } from '../core/schemas.ts';
import { executeWrite, type WriteDeps } from './write.ts';

/**
 * Ergänzt die noch nicht deklarierten Keys in `backlog.jsonc`; `added` nennt sie in der Reihenfolge
 * von `props`. Ohne neuen Key kein Commit. Ein anders deklarierter Key ist `conflict`, ein
 * Akteur ohne Admin-Rechte eine Verletzung mit `details.reason: 'policy'`.
 */
export async function declareProps(
  ctx: ResolvedContext,
  props: Record<string, PropDeclaration>,
  deps?: WriteDeps,
): Promise<{ commit?: string; added: string[] }> {
  if (Object.keys(props).length === 0) return { added: [] };
  const r = await executeWrite(ctx, { kind: 'op', op: { op: 'props.declare', props } }, deps);
  const recorded = r.recorded[0];
  const added = recorded?.op === 'props.declare' ? Object.keys(recorded.props) : [];
  return r.commit === undefined ? { added } : { commit: r.commit, added };
}
