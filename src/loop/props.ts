import type { PropDeclaration } from '../core/schemas.ts';

// Beschreibungen sind englisch und locale-unabhängig: sie landen in `backlog.jsonc`,
// nicht im i18n-Katalog (wie `backlog-texts.ts`).
const str = (description: string): PropDeclaration => ({ type: 'string', description });
const int = (description: string): PropDeclaration => ({ type: 'integer', description });
const bool = (description: string): PropDeclaration => ({ type: 'boolean', description });
const oneOf = (description: string, values: string[]): PropDeclaration => ({
  type: 'enum',
  description,
  values,
});

/** Friert die Deklarationen samt `values` ein; sie werden von Einrichtung und Doctor geteilt. */
function frozen(
  decls: Record<string, PropDeclaration>,
): Readonly<Record<string, Readonly<PropDeclaration>>> {
  for (const decl of Object.values(decls)) {
    if (decl.values !== undefined) Object.freeze(decl.values);
    Object.freeze(decl);
  }
  return Object.freeze(decls);
}

/**
 * Die Properties der Backstube nach `backstube.md §2.4`, deklariert per `props.declare`; bis zu
 * den Enum-Werten eingefroren, ein Schreibversuch wirft `TypeError`.
 */
export const BACKSTUBE_PROPS = frozen({
  'backstube.workflow': str('Workflow of the issue; if unset, the workflow resolution applies'),
  'backstube.phase': str(
    'Current phase: a phase of the workflow, or integrate or close; if unset, the first phase of the workflow',
  ),
  'backstube.harness': str('Harness for all phases of this issue; overrides workflow and config'),
  'backstube.choices': {
    type: 'json',
    description:
      'Answers to process questions, one value per question, for example {"execution": "subagent"}',
  },
  'backstube.plan': str(
    'Path of the plan this issue implements, relative to the project repo; if unset, the session looks for the plan in the branch',
  ),
  'backstube.proposal': str(
    'Path of the proposal this issue implements, relative to the project repo; on an approval of the Backstube, the proposal it approves',
  ),
  'backstube.repo': str(
    'Main project repo when the config lists several; otherwise the first one applies',
  ),
  'backstube.dir': str(
    'Subdirectory of the project repo used as working directory, such as a package in a monorepo',
  ),
  'backstube.status': oneOf('State of the current phase', [
    'running',
    'waiting',
    'done',
    'failed',
    'stalled',
  ]),
  'backstube.attempts': int('Failed attempts of the current phase'),
  'backstube.round': int(
    'Counter of the running loop: review rejections or fix rounds in integrate',
  ),
  'backstube.session': str(
    'Session name of the worker; for open decisions the link to the follow-up question session',
  ),
  'backstube.target': oneOf('Target branch of this issue; overrides the config', [
    'default',
    'sprint',
  ]),
  'backstube.pr': str('URL of the pull request, only with merge via github-pr'),
  'backstube.gate': oneOf('Overrides the plan gate for this issue', ['none', 'plan']),
  'backstube.skip': bool('Do not touch this issue'),
  'backstube.predecided': int(
    'Number of questions that workers of this issue answered themselves by pre-clarification',
  ),
  'backstube.asked_by': str('Issue whose work raised the question'),
  'backstube.route': oneOf('Outcome of the triage', ['answered', 'escalated', 'invalid']),
  'backstube.vetoed': bool(
    'A human rejected the answer of the triage; stays set whatever happens to the question afterwards',
  ),
  'decision.options': {
    type: 'json',
    description:
      'Options of a decision: a list of 2 to 5 {"key", "title", "consequence"}; the answer writes the key to decision.chosen',
  },
  'decision.recommended': str('Key of the recommended option of a decision'),
  'decision.chosen': str('The answer to a decision: key of the chosen option, or an own answer'),
});
