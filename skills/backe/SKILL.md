---
name: backe
description: How to work with a backe backlog through its MCP tools — picking and claiming the next issue, moving it through its states, blocking, pausing and resuming, commenting, splitting work into sub-issues, ordering, recording decisions and batching writes. Use whenever you read or change issues of a backe backlog, or are asked to work through a sprint, a project or a single backe issue.
---

# Working with a backe backlog

backe keeps issues as Markdown files in their own Git repository, the backlog. The repositories
you work on are project repos; an issue names them by their nick in `repos`. Every write is a
signed commit by your identity and reaches the others through Git. People and other agents work
on the same backlog at the same time, so claim before you work and leave a trace of what you did.

## Orientation

- `context_get` tells you who you are, which backlog you write to, and the default project,
  sprint and project repo of this working directory. With `props: true` it also returns the
  declared custom properties and what they mean.
- IDs look like `bk-7f3k2`. A unique start of the random part is enough everywhere an ID is
  expected (`7f3`, at least three characters). An ambiguous short ID fails with the candidates.
- `issue_get` shows one issue with its relations. Comments are left out by default; ask for
  `comments: "last"` or `"all"` when you need them. `fields` trims the result.
- `issue_list` shows open issues by default; `state: ["all"]` shows closed ones too. Lists are
  sorted by `rank`, then by creation.
- `repo_locate` gives the local path of a project repo named in an issue's `repos`.
- `issue_create` in a clone the backlog does not know yet registers it as a project repo in the
  same commit, with a nick from the directory name; the result says so in `notices`.

## The work loop

1. `issue_next` with `claim: true` picks the next ready issue in your context, assigns it to
   you and moves it to `in_progress`. If you already have an issue in `in_progress`, you get
   that one back first, so after a restart you continue where you stopped.
2. Do the work. Write a `comment_add` for anything a reviewer or the next agent needs to know:
   what you found, what you decided and why, what is left.
3. `issue_move` to `review` when someone should look at it, or to `done` when it is finished.
   Put the summary in `reason`; it is stored as a transition comment.
4. Back to step 1. When `issue_next` finds nothing, its error says why: everything waits on
   dependencies, everything is assigned, everything is blocked, or nothing is open.

A claim talks to the remote before it returns, so exactly one agent wins an issue. If you lose
it, `issue_next` with `claim` tries another candidate by itself. `issue_claim` claims a
specific issue. Never work on an issue that is `in_progress` for someone else.

## States

Main line: `backlog` → `todo` → `in_progress` → `review` → `done`. You may move back and forth
along it, also skipping steps, unless the backlog is configured as strict.

Side states, reachable from every state on the main line:

- `blocked` — an acute obstacle during the work. Requires `blocked_by` with at least one issue
  ID: the issue that has to be resolved first.
- `on_hold` — paused for another reason. Give the reason in `reason`.
- `cancelled` — not done and not going to be done.
- `rejected` — should not be done.

`issue_resume` returns a `blocked` or `on_hold` issue to the state it was paused from. A blocked
issue is not released automatically when its blockers are finished; someone has to resume it.
`issue_list` with `mode: "unblockable"` finds blocked issues whose blockers are all finished.

`done`, `cancelled` and `rejected` are left only through `issue_reopen` (to `backlog` by
default, or `to: "todo"`).

Moving an issue to the state it already has changes nothing and is not an error.

## Which relation to use

- `blocked_by` (with state `blocked`): you hit an obstacle while working. Ends with an explicit
  resume.
- `depends_on`: this issue must not start before others are finished. Set while planning; it
  never changes the state and resolves by itself. `issue_next` skips issues with unfinished
  dependencies. Finished means `done`, `cancelled` or `rejected`; when a dependency was
  cancelled or rejected, backe hints that it may never have been delivered.
- `rank`: soft order, smaller comes first. Use `issue_rank` with `top`, `bottom`, `before` or
  `after`; do not compute numbers.
- `parent`: "belongs to", not "comes after". A `depends_on` between an issue and its own
  ancestor or descendant is rejected as a cycle.

## Sub-issues

- `issue_create` with `parent` creates a sub-issue; it takes projects, sprints and repos from
  the parent unless you give them.
- By default the leaves are the units of work: a parent with open sub-issues is not ready, and
  `issue_next` hands out its sub-issues. When all are finished, the parent becomes ready to be
  checked and closed.
- A parent with open sub-issues cannot be moved to `done`. `force` exists for that, but only
  use it when you were told to.
- `issue_next` with `level: "top"` treats a top-level issue and its whole subtree as one unit.
  Whoever holds that parent works freely in its subtree; nobody else can claim issues in it.

## Decisions and questions

A decision is an issue of its own type. An open question that blocks work becomes an issue with
`type: "decision"` (`issue_create`), assigned to the person who decides, and the affected issues
hang on it via `depends_on`. Its body states the question, what triggered it, two or three
options with their consequences, and the option you recommend. The same options go into the
field `decision` as `{"options": [{"key", "title", "consequence"}, ...], "recommended": "<key>"}`
(two to five options; `key`: letters, digits, `-` or `_`, at most 24 characters, unique; it is
what the answer writes). `multi: true` allows several keys in one answer, `own: true` lets the
decider write a free answer instead of an option; leave `own` out for an approval or a fixed
choice. The CLI (`backe issue decide`) and the UI offer exactly these as answers. If you are
already in the middle of the work, move your issue to `blocked` with `blocked_by` set to the
decision issue instead. Do not claim a decision issue; `issue_next` never hands one out.

A decision leaves `todo` or `on_hold` only through `issue_decide` (`id`, `chosen` as a key or a
list of keys, or `own`, and `reason`), also as the operation `issue.decide` in a `batch`; a
plain `issue_move` to `done` fails. The answer lands in the field `answer` (`chosen` or `own`,
`by`, `reason`, `at`), not in a comment or a property; the server sets `by` and `at`. Afterwards
`issue_resume` your blocked issue. `issue_reopen` takes a decision back to `todo` and keeps the
old answer in the comment of that transition.

Answered decisions stay in the backlog as rules for later work, but only what a human decided is
a precedent: `issue_list` with `decided_by: "human"` (it implies `type: "decision"` and state
`done`) finds them. An answer of an agent, a triage included, is never one.

## Properties

Issues can carry custom properties under `props`. `context_get` with `props: true` lists the
declared ones, with type and meaning. Declared properties are checked on write; writes that do
not touch a property are never stopped by it. In `issue_update`, a property set to `null` is
removed.

## Several writes at once

`batch` runs many operations as one commit, all or nothing: if one fails validation, nothing
is written, and the error names the line. New issues get a placeholder (`"ref": "$a"`) that
later operations may use (`"parent": "$a"`, `"depends_on": ["$a"]`); other IDs are written in
full, never as short IDs. Operations carry their preconditions (a move names the state it
comes `from`), so read the current values first. Use `batch` for things that belong together,
such as creating a set of findings or closing a package; for single changes use the dedicated
tools. Claims cannot be batched.

## Attachments

`attachment_add` attaches a file from the working directory (`path`), a link (`url`), or
content given as `text` or `json`. `attachment_get` returns small text attachments inline.

## Errors

A failed call returns `{"error": {"code", "message", "hint"}}`. Hints name backe CLI commands
and flags: a tool corresponds to the command of the same name (`issue_move` ↔
`backe issue move`), a flag to the parameter in snake_case (`--blocked-by` ↔ `blocked_by`).
Typical codes: `not_found` (unknown ID), `validation` and `usage` (bad or conflicting input),
`conflict` (a precondition no longer holds, or an issue was claimed by someone else). After a
`conflict`, read the issue again before you retry.

## Etiquette

- Keep the issue body as the description of the task; put progress and findings in comments.
- Do not move issues you neither hold nor were asked to change.
- Prefer `reason` on every move away from the main line, so the next reader knows why.
