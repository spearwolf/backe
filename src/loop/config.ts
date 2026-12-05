import { type ParseError, parse, printParseErrorCode } from 'jsonc-parser';
import { z } from 'zod';
import { readConfigText } from '../context/user-config.ts';
import { BackeError, schemaError } from '../core/errors.ts';
import { STATES } from '../core/schemas.ts';
import { m } from './config.messages.ts';

/** Eine Phase eines Workflows (`backstube.md §2.5.1`). */
export const PhaseDefSchema = z.strictObject({
  name: z.string().min(1),
  role: z.enum(['slot', 'reviewer', 'backstube']).default('slot'),
  skills: z.array(z.string()).default([]),
  skills_from: z.string().optional(),
  harness: z.string().optional(),
  model: z.string().optional(),
  state_after: z.enum(STATES).optional(),
  gate: z.string().optional(),
  /** Skills, die der Start-Prompt nur bei Proposal-Bezug nennt (`backstube.md §2.5.7`). */
  proposal_skills: z.array(z.string()).default([]),
  /** Vor jedem ersten Start der Phase den Ziel-Branch in den Issue-Branch mergen (`backstube.md §2.6.1`). */
  fresh_base: z.boolean().default(false),
});

/** Eine Prozessfrage eines Workflows (`backstube.md §2.5.6`). */
export const ChoiceSchema = z.strictObject({
  asked_by: z.string().min(1),
  policy: z.enum(['recommended', 'fixed', 'ask']),
  default: z.string().min(1),
  values: z.record(
    z.string(),
    z.strictObject({ skills: z.array(z.string()).default([]), note: z.string().optional() }),
  ),
});

/** Ein Workflow; die Querprüfung (Merge-Phase, reservierte Namen) geschieht bei der Auflösung. */
export const WorkflowDefSchema = z.strictObject({
  repo: z.enum(['required', 'optional', 'none']),
  cwd: z.enum(['worktree', 'repo', 'scratch']),
  phases: z.array(PhaseDefSchema).min(1),
  choices: z.record(z.string(), ChoiceSchema).default({}),
});

export type PhaseDef = z.infer<typeof PhaseDefSchema>;
export type ChoiceDef = z.infer<typeof ChoiceSchema>;
export type WorkflowDef = z.infer<typeof WorkflowDefSchema>;

/** Ereignisse, zu denen `notify.command` läuft (`backstube.md §2.3.4`). */
export const NOTIFY_EVENTS = ['question', 'escalated', 'stalled', 'stuck', 'done'] as const;

const HarnessSchema = z.strictObject({
  runtime: z.enum(['acp', 'remote-control']),
  command: z.array(z.string()).min(1),
  allow: z.array(z.string()).optional(),
  context: z.array(z.string()).optional(),
  project_mcp: z.boolean().optional(),
  /** Permission-Modus, den die Backstube per `session/set_mode` setzt (`backstube.md §2.11.2`). */
  mode: z.string().min(1).default('default'),
  /** Geht unverändert als `_meta` an `session/new`. */
  session_meta: z.record(z.string(), z.unknown()).optional(),
  /**
   * User-Skill-Verzeichnis des Harness (`backstube.md §2.3.5`), wie geschrieben; `~` löst erst der
   * Gebrauch per `expandPath` auf.
   */
  skills_dir: z.string().min(1).optional(),
  /**
   * Default-Modell des Harness; `model` einer Phase mit diesem Harness geht vor
   * (`backstube.md §2.3.5`). Ohne beides wählt der Harness selbst.
   */
  model: z.string().min(1).optional(),
});

const RepoSchema = z.strictObject({
  local_files: z.array(z.string()).default([]),
  prepare: z
    .strictObject({
      run: z.array(z.string()).default([]),
      when_changed: z.array(z.string()).default([]),
    })
    .optional(),
  verify: z.array(z.string()).default([]),
  keep: z.array(z.string()).default([]),
  add_dirs: z.array(z.string()).default([]),
  sources: z.record(z.string(), z.string()).default({}),
  worktrees: z.string().nullable().optional(),
});

const positive = z.number().int().positive();

const LimitsSchema = z.strictObject({
  attempts: positive.default(2),
  review_rounds: positive.default(3),
  integrate_rounds: positive.default(3),
  push_retries: positive.default(3),
  plan_tasks: positive.default(15),
  split_parts: positive.default(12),
  phase_timeout_min: positive.default(240),
  verify_timeout_min: positive.default(30),
  verify_concurrency: positive.default(1),
  tick_s: positive.default(60),
});

/** Host-Config der Backstube nach `backstube.md §2.3.5`; `worktrees` löst `loopPaths` auf. */
export const LoopConfigSchema = z.strictObject({
  target: z.enum(['default', 'sprint']).default('default'),
  merge: z
    .strictObject({
      strategy: z.enum(['squash', 'rebase', 'merge']).default('squash'),
      via: z.enum(['git', 'github-pr']).default('git'),
    })
    .default({ strategy: 'squash', via: 'git' }),
  workflow: z.string().default('direct'),
  workflows: z.record(z.string(), WorkflowDefSchema).default({}),
  harness: z.string().default('claude-acp'),
  harnesses: z.record(z.string(), HarnessSchema).default({}),
  repos: z.record(z.string(), RepoSchema).default({}),
  slots: z.array(z.string()).min(1).default(['bs-w1', 'bs-w2']),
  reviewer: z.string().default('bs-review'),
  triage: z.string().nullable().default('bs-triage'),
  /** Harness der Triage; ohne ihn gilt `harness` (`backstube.md §2.10.3`, §3.33). */
  triage_harness: z.string().optional(),
  triage_targets: z
    .strictObject({
      relief_min: z.number().default(0.3),
      veto_max: z.number().default(0.1),
    })
    .default({ relief_min: 0.3, veto_max: 0.1 }),
  questions: z
    .strictObject({
      via: z.enum(['remote-control', 'backlog']).default('backlog'),
      as: z.string().default('bs-ask'),
    })
    .default({ via: 'backlog', as: 'bs-ask' }),
  notify: z
    .strictObject({
      command: z.array(z.string()).min(1),
      events: z.array(z.enum(NOTIFY_EVENTS)).optional(),
    })
    .optional(),
  human: z.string().min(1),
  gates: z
    .strictObject({
      plan: z.boolean().default(false),
      split: z.boolean().default(true),
      sprint: z.boolean().default(false),
    })
    .default({ plan: false, split: true, sprint: false }),
  worktrees: z.string().optional(),
  ports: z
    .strictObject({ base: positive.default(41000), span: positive.default(100) })
    .default({ base: 41000, span: 100 }),
  limits: LimitsSchema.default(LimitsSchema.parse({})),
  session_title: z.string().default('{id} · {phase} · {title}'),
});

export type LoopConfig = z.infer<typeof LoopConfigSchema>;

/** Liest die Host-Config; ohne Datei `undefined`, Syntax- und Schemafehler als `validation`. */
export async function readLoopConfig(path: string): Promise<LoopConfig | undefined> {
  const text = await readConfigText(path);
  if (text === undefined) return undefined;
  const errors: ParseError[] = [];
  const value: unknown = parse(text, errors, { allowTrailingComma: true });
  const first = errors[0];
  if (first) {
    const line = text.slice(0, first.offset).split('\n').length;
    throw new BackeError('validation', m.syntax(path, line, printParseErrorCode(first.error)));
  }
  const result = LoopConfigSchema.safeParse(value);
  if (!result.success) throw schemaError(path, result.error);
  // Das Ziel `sprint` (`backstube.md §2.6.1`) ist noch nicht gebaut; ohne Abweisung landete jedes
  // Issue still im `default_ref` statt im Sprint-Branch.
  if (result.data.target === 'sprint') {
    throw new BackeError('validation', m.targetSprint(path), { hint: m.targetSprintHint });
  }
  // `github-pr` ist Transportmittel für geschützte Branches (`backstube.md §2.6.5`) und noch nicht
  // gebaut; bis dahin weist das Laden es ab, statt still per `git` zu pushen.
  if (result.data.merge.via === 'github-pr') {
    throw new BackeError('validation', m.githubPr(path), { hint: m.githubPrHint });
  }
  // Unter `rebase` käme ein Issue nie über einen Konflikt hinweg: `integrate` merged den Ziel-Branch
  // in den Issue-Branch, und das Rebase in der Queue verwirft diesen Merge-Commit wieder
  // (`backstube.md §4.2`, »Strategie `rebase`«).
  if (result.data.merge.strategy === 'rebase') {
    throw new BackeError('validation', m.rebaseStrategy(path), { hint: m.rebaseStrategyHint });
  }
  // Im Modus `auto` stellt der Harness keine Permission-Anfrage, die Allowlist greift nicht; ohne
  // die Sperrliste als Hook (`backstube.md §3.32`, noch nicht gebaut) liefe der Worker ungeschützt.
  const auto = Object.entries(result.data.harnesses).find(([, h]) => h.mode === 'auto');
  if (auto !== undefined) {
    throw new BackeError('validation', m.autoMode(path, auto[0]), { hint: m.autoModeHint });
  }
  // Die Triage hat kein Issue, an dem ein unbekannter Harness halten könnte; ohne Abweisung schiede
  // jeder Start vor dem Run aus, ohne Fehlversuch, und keine Frage erreichte je den Menschen.
  const triage = result.data.triage_harness;
  if (triage !== undefined && !Object.hasOwn(result.data.harnesses, triage)) {
    throw new BackeError('validation', m.unknownTriageHarness(path, triage), {
      hint: m.unknownTriageHarnessHint(Object.keys(result.data.harnesses).join(', ')),
    });
  }
  // Rückfrage-Sessions über Remote Control sind späterer Ausbau (`backstube.md §4.2`); bis dahin
  // gehen Rückfragen nur über das Backlog (`backstube.md §3.31`) und das Laden weist den Wert ab.
  if (result.data.questions.via === 'remote-control') {
    throw new BackeError('validation', m.remoteControlQuestions(path), {
      hint: m.remoteControlQuestionsHint,
    });
  }
  return result.data;
}
