import type { Issue } from '../core/schemas.ts';

export type PhaseStatus = 'running' | 'waiting' | 'done' | 'failed' | 'stalled';

const STATUSES: readonly string[] = ['running', 'waiting', 'done', 'failed', 'stalled'];

/** Die `backstube.*`-Properties eines Issues, typisiert (`backstube.md §2.4`). */
export type BackstubeView = {
  workflow?: string;
  phase?: string;
  harness?: string;
  status?: PhaseStatus;
  attempts: number;
  round: number;
  session?: string;
  skip: boolean;
  proposal?: string;
  repo?: string;
  /** `manual`: Freigabe je Job vor dem Merge (`backstube.md §2.6.5`). */
  merge?: string;
  /** Vorab gesetzte oder geerbte Antworten auf Prozessfragen; nur ein JSON-Objekt zählt (`backstube.md §2.5.6`). */
  choices?: Record<string, unknown>;
  /** Pfad des Plans (`backstube.plan`, `backstube.md §2.4`). */
  plan?: string;
  /** Gate-Zustand des Plans (`backstube.gate`, `backstube.md §2.4`). */
  gate?: string;
};

export function backstubeView(issue: Issue): BackstubeView {
  const props = issue.props ?? {};
  const str = (key: string): string | undefined => {
    const v = props[`backstube.${key}`];
    return typeof v === 'string' ? v : undefined;
  };
  const count = (key: string): number => {
    const v = props[`backstube.${key}`];
    return typeof v === 'number' && Number.isInteger(v) ? v : 0;
  };
  const status = str('status');
  const view: BackstubeView = {
    attempts: count('attempts'),
    round: count('round'),
    skip: props['backstube.skip'] === true,
  };
  for (const key of [
    'workflow',
    'phase',
    'harness',
    'session',
    'proposal',
    'repo',
    'merge',
    'plan',
    'gate',
  ] as const) {
    const v = str(key);
    if (v !== undefined) view[key] = v;
  }
  const choices = props['backstube.choices'];
  if (typeof choices === 'object' && choices !== null && !Array.isArray(choices)) {
    view.choices = choices as Record<string, unknown>;
  }
  if (status !== undefined && STATUSES.includes(status)) view.status = status as PhaseStatus;
  return view;
}

/**
 * Verweis auf das Haupt-Repo eines Issues nach `backstube.md §2.5.3`, Punkt 1: `backstube.repo`,
 * sonst der erste Eintrag in `repos`, roh (`name` oder `name@ref`) und ungeprüft.
 */
export function mainRepoRef(issue: Issue): string | undefined {
  return backstubeView(issue).repo ?? issue.repos?.[0];
}
