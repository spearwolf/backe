/**
 * Schreibende Tools (backe.md §2.19): jedes ruft genau einen Service, der genau eine Operation
 * (bzw. `batch` einen Batch) schreibt. Die Warteschlange und der Sync-Nachlauf stecken in
 * `runTool` mit `kind: 'write'`.
 */
import { z } from 'zod';
import type { ResolvedContext } from '../context/resolve.ts';
import { BackeError } from '../core/errors.ts';
import { PROP_KEY_RE } from '../core/names.ts';
import { DecisionInputSchema } from '../core/schemas.ts';
import {
  type AttachmentSource,
  addAttachment,
  attachmentLimits,
  loadAttachmentSource,
} from '../services/attachments.ts';
import { runBatch } from '../services/batch.ts';
import { addComment } from '../services/comments.ts';
import {
  createIssue,
  decideIssue,
  deleteIssue,
  editIssue,
  moveIssue,
  type RankPositionInput,
  rankIssue,
  reopenIssue,
  resumeIssue,
} from '../services/issues.ts';
import { batchJson, outcomeJson } from '../services/views.ts';
import { ALL_SURFACES, type ToolDef, type ToolSurface, tool } from './define.ts';
import { m } from './tools.messages.ts';

const strings = z.array(z.string());

/**
 * `props` als Objekt zu den Ausdrücken `<key>:=<json>` für den Service; `null` ist nur mit
 * `allowNull` erlaubt (`issue_update`) und wird zum Entfernen des Keys.
 */
export function propsArgs(
  props: Record<string, unknown>,
  allowNull: boolean,
): { props: string[]; unset: string[] } {
  const out = { props: [] as string[], unset: [] as string[] };
  for (const [key, value] of Object.entries(props)) {
    if (!PROP_KEY_RE.test(key)) {
      throw new BackeError('validation', m.invalidPropKey(key), {
        hint: m.invalidPropKeyHint,
      });
    }
    if (value === null) {
      if (!allowNull) {
        throw new BackeError('validation', m.nullOnlyInUpdate(key));
      }
      out.unset.push(key);
    } else {
      out.props.push(`${key}:=${JSON.stringify(value)}`);
    }
  }
  return out;
}

type RankArgs = {
  top?: boolean | undefined;
  bottom?: boolean | undefined;
  before?: string | undefined;
  after?: string | undefined;
  value?: number | undefined;
};

function rankPosition(a: RankArgs): RankPositionInput {
  const given: RankPositionInput[] = [];
  if (a.top === true) given.push({ top: true });
  if (a.bottom === true) given.push({ bottom: true });
  if (a.before !== undefined) given.push({ before: a.before });
  if (a.after !== undefined) given.push({ after: a.after });
  if (a.value !== undefined) {
    if (!Number.isInteger(a.value)) {
      throw new BackeError('validation', m.invalidRank(a.value), {
        hint: m.invalidRankHint,
      });
    }
    given.push({ value: a.value });
  }
  const [only] = given;
  if (given.length !== 1 || only === undefined) {
    throw new BackeError('usage', m.exactlyOnePosition, {
      hint: m.exactlyOnePositionHint,
    });
  }
  return only;
}

type AttachArgs = {
  name: string;
  path?: string | undefined;
  url?: string | undefined;
  json?: string | undefined;
  text?: string | undefined;
};

/**
 * Die Quelle eines Anhangs. `path` darf nur auf eine Datei im Arbeitsverzeichnis des Servers
 * zeigen, auch über Symlinks hinweg: Ein Agent soll keine beliebige Datei, die der Prozess lesen
 * kann, in den geteilten, signierten Backlog committen. Ohne Arbeitsverzeichnis gibt es keinen `path`.
 */
async function attachSource(
  a: AttachArgs,
  ctx: ResolvedContext,
  cwd: string | undefined,
): Promise<AttachmentSource> {
  const given = [a.path, a.url, a.json, a.text].filter((v) => v !== undefined).length;
  if (given !== 1) {
    throw new BackeError('usage', m.exactlyOneSource);
  }
  if (cwd === undefined && a.path !== undefined) {
    throw new BackeError('validation', m.pathNotAvailable, {
      hint: m.pathNotAvailableHint,
    });
  }
  return loadAttachmentSource(a, {
    // Ohne `cwd` ist `path` oben abgelehnt; `base` liest der Lader nur für `path`.
    base: cwd ?? '',
    home: ctx.homes.home,
    ...(await attachmentLimits(ctx)),
    confine: true,
  });
}

/**
 * Operationen, die `batch` im MCP-Modus annimmt: dieselben Writes wie die Einzel-Tools, dazu
 * `issue.delete` nur mit `--allow-delete`. Alles andere (Projekte, Sprints, Repos, User, Löschen
 * von Kommentaren und Anhängen) bleibt dem CLI vorbehalten (backe.md §2.19).
 */
const BATCH_OPS: ReadonlySet<string> = new Set([
  'issue.create',
  'issue.edit',
  'issue.decide',
  'issue.move',
  'issue.resume',
  'issue.reopen',
  'issue.rank',
  'comment.add',
  'attach.add',
]);

/** `answer.at` setzt der Write aus seiner Uhr (rueckfragen.md §2.11.3); eine mitgeschickte Zeit gilt nicht. */
function withoutAnswerTime(o: Record<string, unknown>): Record<string, unknown> {
  const { answer } = o;
  if (o.op !== 'issue.decide' || typeof answer !== 'object' || answer === null) return o;
  const { at: _client, ...rest } = answer as Record<string, unknown>;
  return { ...o, answer: rest };
}

/**
 * Lehnt die erste Operation mit einem `op` außerhalb von {@link BATCH_OPS} ab, bevor der Batch
 * etwas liest oder schreibt. Einträge ohne String-`op` prüft `runBatch` mit seiner eigenen Meldung.
 * Jede Operation steht auf einer eigenen Zeile; die Nummer zählt wie dort ab 1.
 */
export function rejectBatchOps(
  ops: readonly Record<string, unknown>[],
  allowDelete: boolean,
  surface: ToolSurface,
): void {
  ops.forEach((o, i) => {
    const op = o.op;
    if (typeof op !== 'string') return;
    if (BATCH_OPS.has(op) || (allowDelete && op === 'issue.delete')) return;
    const line = i + 1;
    throw new BackeError('validation', m.opNotAvailable(line, op, surface), {
      details: { line },
    });
  });
}

export const WRITE_TOOLS: readonly ToolDef[] = [
  tool({
    name: 'issue_create',
    description: 'Create an issue (like backe issue create); props is an object',
    input: z.strictObject({
      title: z.string(),
      body: z.string().optional(),
      state: z.string().optional(),
      projects: strings.optional(),
      sprints: strings.optional(),
      repos: strings.optional(),
      assignee: z.string().optional(),
      depends_on: strings.optional(),
      parent: z.string().optional(),
      props: z.record(z.string(), z.unknown()).optional(),
      type: z.literal('decision').optional(),
      decision: DecisionInputSchema.optional(),
    }),
    kind: 'write',
    surfaces: ALL_SURFACES,
    run: async (ctx, a, env) => {
      const input: Parameters<typeof createIssue>[1] = { title: a.title };
      if (a.body !== undefined) input.body = a.body;
      if (a.state !== undefined) input.state = a.state;
      if (a.projects !== undefined) input.projects = a.projects;
      if (a.sprints !== undefined) input.sprints = a.sprints;
      if (a.repos !== undefined) input.repos = a.repos;
      if (a.assignee !== undefined) input.assignee = a.assignee;
      if (a.depends_on !== undefined) input.deps = a.depends_on;
      if (a.parent !== undefined) input.parent = a.parent;
      if (a.props !== undefined) input.props = propsArgs(a.props, false).props;
      if (a.type !== undefined) input.type = a.type;
      if (a.decision !== undefined) input.decision = a.decision;
      return outcomeJson(await createIssue(ctx, input, env.deps?.write));
    },
  }),
  tool({
    name: 'issue_update',
    description:
      'Change an issue (like backe issue edit / assign); parent and assignee: null removes, props: null removes the key',
    input: z.strictObject({
      id: z.string(),
      title: z.string().optional(),
      body: z.string().optional(),
      add_projects: strings.optional(),
      rm_projects: strings.optional(),
      add_sprints: strings.optional(),
      rm_sprints: strings.optional(),
      add_deps: strings.optional(),
      rm_deps: strings.optional(),
      parent: z.string().nullable().optional(),
      assignee: z.string().nullable().optional(),
      props: z.record(z.string(), z.unknown()).optional(),
      decision: DecisionInputSchema.optional(),
    }),
    kind: 'write',
    surfaces: ALL_SURFACES,
    run: async (ctx, a, env) => {
      const input: Parameters<typeof editIssue>[2] = {};
      if (a.title !== undefined) input.title = a.title;
      if (a.body !== undefined) input.body = a.body;
      if (a.add_projects !== undefined) input.addProjects = a.add_projects;
      if (a.rm_projects !== undefined) input.rmProjects = a.rm_projects;
      if (a.add_sprints !== undefined) input.addSprints = a.add_sprints;
      if (a.rm_sprints !== undefined) input.rmSprints = a.rm_sprints;
      if (a.add_deps !== undefined) input.addDeps = a.add_deps;
      if (a.rm_deps !== undefined) input.rmDeps = a.rm_deps;
      if (a.parent !== undefined) input.parent = a.parent;
      if (a.assignee !== undefined) input.assignee = a.assignee;
      if (a.decision !== undefined) input.decision = a.decision;
      if (a.props !== undefined) {
        const p = propsArgs(a.props, true);
        input.props = p.props;
        input.unsetProps = p.unset;
      }
      return outcomeJson(await editIssue(ctx, a.id, input, env.deps?.write));
    },
  }),
  tool({
    name: 'issue_decide',
    description:
      'Answer a decision (like backe issue decide); chosen is an option key or a list of keys (several only with decision.multi), own a free-text answer; exactly one of chosen or own',
    input: z.strictObject({
      id: z.string(),
      chosen: z.union([z.string(), z.array(z.string()).min(1)]).optional(),
      own: z.string().optional(),
      reason: z.string().optional(),
    }),
    kind: 'write',
    surfaces: ALL_SURFACES,
    run: async (ctx, a, env) => {
      const input: Parameters<typeof decideIssue>[2] = {};
      if (a.chosen !== undefined)
        input.choice = typeof a.chosen === 'string' ? [a.chosen] : a.chosen;
      if (a.own !== undefined) input.own = a.own;
      if (a.reason !== undefined) input.reason = a.reason;
      return outcomeJson(await decideIssue(ctx, a.id, input, env.deps?.write));
    },
  }),
  tool({
    name: 'issue_move',
    description: 'Move an issue to a state (like backe issue move)',
    input: z.strictObject({
      id: z.string(),
      to: z.string(),
      reason: z.string().optional(),
      blocked_by: strings.optional(),
      force: z.boolean().optional(),
    }),
    kind: 'write',
    surfaces: ALL_SURFACES,
    run: async (ctx, a, env) => {
      const input: Parameters<typeof moveIssue>[2] = { to: a.to };
      if (a.reason !== undefined) input.reason = a.reason;
      if (a.blocked_by !== undefined) input.blockedBy = a.blocked_by;
      if (a.force !== undefined) input.force = a.force;
      return outcomeJson(await moveIssue(ctx, a.id, input, env.deps?.write));
    },
  }),
  tool({
    name: 'issue_resume',
    description: 'Resume a blocked issue (like backe issue resume)',
    input: z.strictObject({ id: z.string(), reason: z.string().optional() }),
    kind: 'write',
    surfaces: ALL_SURFACES,
    run: async (ctx, a, env) =>
      outcomeJson(
        await resumeIssue(
          ctx,
          a.id,
          a.reason === undefined ? {} : { reason: a.reason },
          env.deps?.write,
        ),
      ),
  }),
  tool({
    name: 'issue_reopen',
    description: 'Reopen a closed issue (like backe issue reopen)',
    input: z.strictObject({
      id: z.string(),
      to: z.string().optional(),
      reason: z.string().optional(),
    }),
    kind: 'write',
    surfaces: ALL_SURFACES,
    run: async (ctx, a, env) => {
      const input: Parameters<typeof reopenIssue>[2] = {};
      if (a.to !== undefined) input.to = a.to;
      if (a.reason !== undefined) input.reason = a.reason;
      return outcomeJson(await reopenIssue(ctx, a.id, input, env.deps?.write));
    },
  }),
  tool({
    name: 'issue_rank',
    description:
      'Rerank an issue (like backe issue rank); exactly one of top, bottom, before, after, value',
    input: z.strictObject({
      id: z.string(),
      top: z.boolean().optional(),
      bottom: z.boolean().optional(),
      before: z.string().optional(),
      after: z.string().optional(),
      value: z.number().optional(),
    }),
    kind: 'write',
    surfaces: ALL_SURFACES,
    run: async (ctx, a, env) =>
      outcomeJson(await rankIssue(ctx, a.id, rankPosition(a), env.deps?.write)),
  }),
  tool({
    name: 'issue_delete',
    description: 'Delete an issue permanently (like backe issue delete); only with --allow-delete',
    gate: 'allowDelete',
    input: z.strictObject({
      id: z.string(),
      force: z.boolean().optional(),
      children: z.enum(['orphan', 'recursive']).optional(),
    }),
    kind: 'write',
    surfaces: ALL_SURFACES,
    run: async (ctx, a, env) => {
      const input: Parameters<typeof deleteIssue>[2] = {};
      if (a.force !== undefined) input.force = a.force;
      if (a.children !== undefined) input.children = a.children;
      return outcomeJson(await deleteIssue(ctx, a.id, input, env.deps?.write));
    },
  }),
  tool({
    name: 'comment_add',
    description: 'Write a comment on an issue (like backe comment add)',
    input: z.strictObject({ id: z.string(), body: z.string() }),
    kind: 'write',
    surfaces: ALL_SURFACES,
    run: async (ctx, a, env) => outcomeJson(await addComment(ctx, a.id, a.body, env.deps?.write)),
  }),
  tool({
    name: 'attachment_add',
    description:
      'Add an attachment (like backe attach add); exactly one of path (file in the server working directory, relative to it), url, json, text',
    input: z.strictObject({
      id: z.string(),
      name: z.string(),
      path: z.string().optional(),
      url: z.string().optional(),
      json: z.string().optional(),
      text: z.string().optional(),
    }),
    kind: 'write',
    surfaces: ALL_SURFACES,
    run: async (ctx, a, env) => {
      const source = await attachSource(a, ctx, env.cwd);
      return outcomeJson(await addAttachment(ctx, a.id, { name: a.name, source }, env.deps?.write));
    },
  }),
  tool({
    name: 'batch',
    description:
      'Several operations in one commit (like backe batch); ops are objects in the format of backe.md §2.16.6, placeholders such as $a link them; supported: issue.create, issue.edit, issue.decide, issue.move, issue.resume, issue.reopen, issue.rank, comment.add, attach.add with url and, with --allow-delete, issue.delete',
    input: z.strictObject({ ops: z.array(z.record(z.string(), z.unknown())) }),
    kind: 'write',
    surfaces: ALL_SURFACES,
    run: async (ctx, a, env) => {
      if (a.ops.length === 0) {
        throw new BackeError('usage', m.batchEmpty);
      }
      rejectBatchOps(a.ops, env.allowDelete, env.surface);
      const text = a.ops.map((o) => JSON.stringify(withoutAnswerTime(o))).join('\n');
      return batchJson(await runBatch(ctx, text, env.deps?.write));
    },
  }),
];
