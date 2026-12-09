/**
 * Proposal-Bezug vor dem ersten Start (`backstube.md §2.5.7` Punkt 2): der Status im Kopf des
 * Proposals im Ziel-Branch. Ein Textabgleich, kein Urteil.
 */
import { BackeError } from '../core/errors.ts';
import type { Issue } from '../core/schemas.ts';
import { isSettled } from '../core/state.ts';
import { git } from '../git/exec.ts';
import { chosenOf, isDecision } from './decision-read.ts';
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

/** Index der ersten Zeile des Kopfs (vor der ersten `## `-Überschrift), die `Status:` enthält; sonst -1. */
function statusLine(lines: readonly string[]): number {
  for (const [i, line] of lines.entries()) {
    if (line.startsWith('## ')) return -1;
    if (line.includes('Status:')) return i;
  }
  return -1;
}

/** Wo der Wert hinter `Status:` beginnt, ohne Zierrat wie `**` oder `>`. */
function valueStart(line: string): number {
  const at = line.indexOf('Status:') + 'Status:'.length;
  return at + (/^[\s*_>]*/.exec(line.slice(at))?.[0].length ?? 0);
}

/**
 * Status aus der ersten Zeile des Kopfs (vor der ersten `## `-Überschrift), die `Status:` enthält:
 * das erste Wort danach, bzw. `Pre-Proposal` und `in Umsetzung`, ohne Groß-/Kleinschreibung.
 * Ein anderer Wert oder keine Zeile ergibt `undefined`.
 */
export function parseProposalStatus(text: string): string | undefined {
  const line = text.split('\n')[statusLine(text.split('\n'))];
  if (line === undefined) return undefined;
  const value = line.slice(valueStart(line)).toLowerCase();
  return PROPOSAL_STATUSES.find(
    (s) => value.startsWith(s) && !/^\p{L}/u.test(value.slice(s.length)),
  );
}

/**
 * Der Text mit `spezifiziert` statt `Entwurf` bzw. `Pre-Proposal` in der Status-Zeile des Kopfs,
 * der Rest der Zeile bleibt; `undefined`, wenn dort kein Entwurf steht (`backstube.md §2.5.7`).
 */
export function specifyStatus(text: string): string | undefined {
  const lines = text.split('\n');
  const i = statusLine(lines);
  const line = lines[i];
  const status = parseProposalStatus(text);
  if (line === undefined || (status !== 'entwurf' && status !== 'pre-proposal')) return undefined;
  const start = valueStart(line);
  lines[i] = `${line.slice(0, start)}spezifiziert${line.slice(start + status.length)}`;
  return lines.join('\n');
}

export type Approval = { state: 'approved' | 'open' | 'declined'; id: string };

/**
 * Die Freigabe eines Proposals im Entwurf (`backstube.md §2.5.7` Punkt 2): Entscheidungen der
 * Backstube mit `backstube.proposal` auf `path` im Repo `repo`. Eine erledigte gibt frei, sonst
 * wartet das Issue auf eine offene; bleibt nur eine abgelehnte, gilt die jüngste.
 */
export function approvalOf(
  issues: Iterable<Issue>,
  path: string,
  repo: string,
): Approval | undefined {
  const mine = [...issues].filter(
    (i) =>
      i.creator === 'backstube' &&
      isDecision(i) &&
      i.props?.['backstube.proposal'] === path &&
      (i.repos ?? []).includes(repo),
  );
  // `done` mit `decline` lehnt ab wie ein Abbruch (`backstube.md §2.5.7`).
  const done = mine.find((i) => i.state === 'done' && chosenOf(i) !== 'decline');
  if (done !== undefined) return { state: 'approved', id: done.id };
  const open = mine.find((i) => !isSettled(i.state));
  if (open !== undefined) return { state: 'open', id: open.id };
  const declined = mine.sort((a, b) => (a.created ?? '').localeCompare(b.created ?? '')).at(-1);
  return declined === undefined ? undefined : { state: 'declined', id: declined.id };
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
