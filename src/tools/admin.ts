/**
 * Verwaltungs-Tools nur für `backe ui` (ui.md §2.3.2): Links, Kommentare, Anhänge, Projekte,
 * Sprints, Repos und Users ändern oder löschen. Wie bei den schreibenden Tools ruft jedes genau
 * einen Service, die Ergebnisse sind die `outcomeJson` der CLI-Befehle mit `--format json`. MCP
 * bietet sie nicht an.
 */
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { BackeError } from '../core/errors.ts';
import { createAgent } from '../services/agent.ts';
import { removeAttachment } from '../services/attachments.ts';
import { deleteComment, editComment } from '../services/comments.ts';
import { linkIssue, unlinkIssue } from '../services/issues.ts';
import { createProject, moveProject, removeProject } from '../services/projects.ts';
import { checkRepoResult } from '../services/repo-check.ts';
import { addRepoAt, removeRepo } from '../services/repos.ts';
import {
  closeSprint,
  createSprint,
  editSprint,
  type SprintEditInput,
} from '../services/sprints.ts';
import { addUser, removeUser, revokeKey } from '../services/users.ts';
import { outcomeJson, repoAddJson, repoCheckJson } from '../services/views.ts';
import { type ToolDef, tool } from './define.ts';
import { m } from './tools.messages.ts';

const UI_ONLY = ['ui'] as const;

export const ADMIN_TOOLS: readonly ToolDef[] = [
  tool({
    name: 'issue_link',
    description:
      'Link an issue to a project repo or URL (like backe issue link); target is name[@ref] or URL',
    input: z.strictObject({ id: z.string(), target: z.string() }),
    kind: 'write',
    surfaces: UI_ONLY,
    run: async (ctx, a, env) => outcomeJson(await linkIssue(ctx, a.id, a.target, env.deps?.write)),
  }),
  tool({
    name: 'issue_unlink',
    description: 'Remove the link from an issue to a project repo (like backe issue unlink)',
    input: z.strictObject({ id: z.string(), repo: z.string() }),
    kind: 'write',
    surfaces: UI_ONLY,
    run: async (ctx, a, env) => outcomeJson(await unlinkIssue(ctx, a.id, a.repo, env.deps?.write)),
  }),
  tool({
    name: 'comment_edit',
    description:
      'Edit your own comment (like backe comment edit); comment is the file name or index',
    input: z.strictObject({ id: z.string(), comment: z.string(), body: z.string() }),
    kind: 'write',
    surfaces: UI_ONLY,
    run: async (ctx, a, env) =>
      outcomeJson(await editComment(ctx, a.id, a.comment, a.body, env.deps?.write)),
  }),
  tool({
    name: 'comment_delete',
    description:
      'Delete your own comment (like backe comment delete); comment is the file name or index',
    input: z.strictObject({ id: z.string(), comment: z.string() }),
    kind: 'write',
    surfaces: UI_ONLY,
    run: async (ctx, a, env) =>
      outcomeJson(await deleteComment(ctx, a.id, a.comment, env.deps?.write)),
  }),
  tool({
    name: 'attachment_rm',
    description: 'Remove an attachment from an issue (like backe attach rm)',
    input: z.strictObject({ id: z.string(), name: z.string() }),
    kind: 'write',
    surfaces: UI_ONLY,
    run: async (ctx, a, env) =>
      outcomeJson(await removeAttachment(ctx, a.id, a.name, env.deps?.write)),
  }),
  tool({
    name: 'project_create',
    description: 'Create a project (like backe project create); path may nest with /',
    input: z.strictObject({
      path: z.string(),
      title: z.string().optional(),
      lead: z.string().optional(),
      body: z.string().optional(),
    }),
    kind: 'write',
    surfaces: UI_ONLY,
    run: async (ctx, a, env) => {
      const input: Parameters<typeof createProject>[1] = { path: a.path };
      if (a.title !== undefined) input.title = a.title;
      if (a.lead !== undefined) input.lead = a.lead;
      if (a.body !== undefined) input.body = a.body;
      return outcomeJson(await createProject(ctx, input, env.deps?.write));
    },
  }),
  tool({
    name: 'project_mv',
    description: 'Move or rename a project (like backe project mv)',
    input: z.strictObject({ from: z.string(), to: z.string() }),
    kind: 'write',
    surfaces: UI_ONLY,
    run: async (ctx, a, env) => outcomeJson(await moveProject(ctx, a.from, a.to, env.deps?.write)),
  }),
  tool({
    name: 'project_rm',
    description:
      'Remove a project (like backe project rm); reassign moves its issues to another project, detach removes it from them; not both',
    input: z.strictObject({
      path: z.string(),
      reassign: z.string().optional(),
      detach: z.boolean().optional(),
    }),
    kind: 'write',
    surfaces: UI_ONLY,
    run: async (ctx, a, env) => {
      const input: Parameters<typeof removeProject>[2] = {};
      if (a.reassign !== undefined) input.reassign = a.reassign;
      if (a.detach !== undefined) input.detach = a.detach;
      return outcomeJson(await removeProject(ctx, a.path, input, env.deps?.write));
    },
  }),
  tool({
    name: 'sprint_create',
    description: 'Create a sprint (like backe sprint create); start and end as dates',
    input: z.strictObject({
      slug: z.string(),
      title: z.string().optional(),
      start: z.string().optional(),
      end: z.string().optional(),
      body: z.string().optional(),
    }),
    kind: 'write',
    surfaces: UI_ONLY,
    run: async (ctx, a, env) => {
      const input: Parameters<typeof createSprint>[1] = { slug: a.slug };
      if (a.title !== undefined) input.title = a.title;
      if (a.start !== undefined) input.start = a.start;
      if (a.end !== undefined) input.end = a.end;
      if (a.body !== undefined) input.body = a.body;
      return outcomeJson(await createSprint(ctx, input, env.deps?.write));
    },
  }),
  tool({
    name: 'sprint_update',
    description:
      'Edit a sprint (like backe sprint edit): title, start and end as dates or null to remove them, body is the sprint goal',
    input: z.strictObject({
      slug: z.string(),
      title: z.string().optional(),
      start: z.string().nullable().optional(),
      end: z.string().nullable().optional(),
      body: z.string().optional(),
    }),
    kind: 'write',
    surfaces: UI_ONLY,
    run: async (ctx, a, env) => {
      const input: SprintEditInput = {};
      if (a.title !== undefined) input.title = a.title;
      if (a.start !== undefined) input.start = a.start;
      if (a.end !== undefined) input.end = a.end;
      if (a.body !== undefined) input.body = a.body;
      return outcomeJson(await editSprint(ctx, a.slug, input, env.deps?.write));
    },
  }),
  tool({
    name: 'sprint_close',
    description:
      'Close a sprint (like backe sprint close); carry_over moves its open issues to another sprint',
    input: z.strictObject({ slug: z.string(), carry_over: z.string().optional() }),
    kind: 'write',
    surfaces: UI_ONLY,
    run: async (ctx, a, env) => {
      const input: Parameters<typeof closeSprint>[2] = {};
      if (a.carry_over !== undefined) input.carryOver = a.carry_over;
      return outcomeJson(await closeSprint(ctx, a.slug, input, env.deps?.write));
    },
  }),
  tool({
    name: 'repo_add',
    description:
      'Register a project repo (like backe repo add): path is a directory in a clone, which also binds it on this host; without a clone url registers only the entry. ref is the default ref, description the text. Needs path or url',
    input: z.strictObject({
      path: z.string().optional(),
      name: z.string().optional(),
      url: z.string().optional(),
      ref: z.string().optional(),
      description: z.string().optional(),
      force: z.boolean().optional(),
    }),
    kind: 'write',
    surfaces: UI_ONLY,
    run: async (ctx, a, env) => {
      // Der Server hat kein Arbeitsverzeichnis, das ein Project-Repo meinte (repos.md §2.10).
      if (a.path === undefined && a.url === undefined) {
        throw new BackeError('usage', m.repoAddNeedsPathOrUrl);
      }
      // Der Server hat kein Arbeitsverzeichnis, gegen das ein relativer Pfad gälte.
      if (a.path !== undefined && !isAbsolute(a.path)) {
        throw new BackeError('usage', m.repoAddPathNotAbsolute(a.path));
      }
      const input: Parameters<typeof addRepoAt>[1] = {};
      if (a.path !== undefined) input.path = a.path;
      if (a.name !== undefined) input.name = a.name;
      if (a.url !== undefined) input.url = a.url;
      if (a.ref !== undefined) input.defaultRef = a.ref;
      if (a.description !== undefined) input.body = a.description;
      if (a.force === true) input.force = true;
      return repoAddJson(await addRepoAt(ctx, input, env.deps?.write));
    },
  }),
  tool({
    name: 'repo_rm',
    description: 'Remove a project repo (like backe repo rm)',
    input: z.strictObject({ name: z.string() }),
    kind: 'write',
    surfaces: UI_ONLY,
    run: async (ctx, a, env) => outcomeJson(await removeRepo(ctx, a.name, env.deps?.write)),
  }),
  tool({
    name: 'repo_check',
    description:
      'Check project repos (like backe repo check); findings carry their level, errors are not a failure',
    input: z.strictObject({
      names: z.array(z.string()).optional(),
      remote: z.boolean().optional(),
      fresh: z.boolean().optional(),
    }),
    kind: 'read',
    surfaces: UI_ONLY,
    run: async (ctx, a) => {
      const input: Parameters<typeof checkRepoResult>[1] = {};
      if (a.names !== undefined) input.names = a.names;
      if (a.remote === true) input.remote = true;
      if (a.fresh === true) input.fresh = true;
      return repoCheckJson(await checkRepoResult(ctx, input));
    },
  }),
  tool({
    name: 'user_add',
    description:
      'Add a user (like backe user add); key is the public key line (ssh-ed25519 AAAA...), not a path',
    input: z.strictObject({
      handle: z.string(),
      key: z.string(),
      name: z.string().optional(),
      agent: z.boolean().optional(),
      operator: z.string().optional(),
    }),
    kind: 'write',
    surfaces: UI_ONLY,
    run: async (ctx, a, env) => {
      const input: Parameters<typeof addUser>[1] = { handle: a.handle, key: a.key };
      if (a.name !== undefined) input.name = a.name;
      if (a.agent === true) input.agent = true;
      if (a.operator !== undefined) input.operator = a.operator;
      return outcomeJson(await addUser(ctx, input, env.deps?.write));
    },
  }),
  tool({
    name: 'user_create_agent',
    description:
      'Create an agent with its own key pair (like backe user create-agent); answers handle, key_path and commit',
    input: z.strictObject({ handle: z.string(), name: z.string().optional() }),
    kind: 'write',
    surfaces: UI_ONLY,
    run: async (ctx, a, env) => {
      const input: Parameters<typeof createAgent>[1] = { handle: a.handle };
      if (a.name !== undefined) input.name = a.name;
      const r = await createAgent(ctx, input, env.deps?.write);
      return { handle: a.handle, key_path: r.keyPath, commit: r.commit };
    },
  }),
  tool({
    name: 'user_revoke_key',
    description:
      'Revoke a user key (like backe user revoke-key); fingerprint is full or a prefix of 8+ characters',
    input: z.strictObject({ handle: z.string(), fingerprint: z.string() }),
    kind: 'write',
    surfaces: UI_ONLY,
    run: async (ctx, a, env) =>
      outcomeJson(await revokeKey(ctx, a.handle, a.fingerprint, env.deps?.write)),
  }),
  tool({
    name: 'user_rm',
    description: 'Remove a user (like backe user rm)',
    input: z.strictObject({ handle: z.string() }),
    kind: 'write',
    surfaces: UI_ONLY,
    run: async (ctx, a, env) => outcomeJson(await removeUser(ctx, a.handle, env.deps?.write)),
  }),
];
