/**
 * Proposal-Bezug vor dem ersten Start (`backstube.md §2.5.7` Punkt 2): der Status im Kopf des
 * Proposals im Ziel-Branch. Ein Textabgleich, kein Urteil.
 */
import { BackeError } from '../core/errors.ts';
import { git } from '../git/exec.ts';
import type { HoldReason } from './workflows.ts';
import { resolveBase } from './worktree.ts';

export const PROPOSAL_STATUSES = [
  'pre-proposal',
  'entwurf',
  'spezifiziert',
  'in umsetzung',
  'gebaut',
  'verworfen',
] as const;

/**
 * Status aus der ersten Zeile des Kopfs (vor der ersten `## `-Überschrift), die `Status:` enthält:
 * das erste Wort danach, bzw. `Pre-Proposal` und `in Umsetzung`, ohne Groß-/Kleinschreibung.
 * Ein anderer Wert oder keine Zeile ergibt `undefined`.
 */
export function parseProposalStatus(text: string): string | undefined {
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('## ')) return undefined;
    const at = line.indexOf('Status:');
    if (at < 0) continue;
    const value = line
      .slice(at + 'Status:'.length)
      .replace(/^[\s*_>]+/, '')
      .toLowerCase();
    return PROPOSAL_STATUSES.find(
      (s) => value.startsWith(s) && !/^\p{L}/u.test(value.slice(s.length)),
    );
  }
  return undefined;
}

/** Hindernis, das ein Status dem Start setzt; `undefined`, wenn das Proposal umsetzbar ist. */
export function proposalHold(
  status: string | undefined,
  path: string,
  exists: boolean,
): HoldReason | undefined {
  const detail = (s: string | undefined) => ({ path, status: s ?? '' });
  if (!exists) return { code: 'proposal_missing', detail: detail(undefined) };
  switch (status) {
    case 'spezifiziert':
    case 'in umsetzung':
      return undefined;
    case 'pre-proposal':
    case 'entwurf':
      return { code: 'proposal_not_specified', detail: detail(status) };
    case 'gebaut':
      return { code: 'proposal_built', detail: detail(status) };
    case 'verworfen':
      return { code: 'proposal_rejected', detail: detail(status) };
    default:
      return { code: 'proposal_unreadable', detail: detail(status) };
  }
}

/**
 * Liest das Proposal im Ziel-Branch (frisch gefetcht, `resolveBase`) und prüft seinen Status. Ein
 * gescheiterter Fetch ist kein Hindernis: dann gilt der lokale Ziel-Branch (`backstube.md §2.5.3`).
 */
export async function checkProposal(i: {
  clone: string;
  canonical?: string;
  defaultRef: string;
  path: string;
}): Promise<HoldReason | undefined> {
  let ref = `refs/heads/${i.defaultRef}`;
  if (i.canonical !== undefined) {
    try {
      ref = (await resolveBase(i.clone, { canonical: i.canonical, defaultRef: i.defaultRef })).ref;
    } catch (error) {
      if (!(error instanceof BackeError)) throw error;
    }
  }
  // Exit 128: Ref oder Pfad fehlt; das Proposal gibt es dann im Ziel-Branch nicht.
  const shown = await git(['show', `${ref}:${i.path}`], { cwd: i.clone, okExitCodes: [0, 128] });
  if (shown.exitCode !== 0) return proposalHold(undefined, i.path, false);
  return proposalHold(parseProposalStatus(shown.stdout), i.path, true);
}
