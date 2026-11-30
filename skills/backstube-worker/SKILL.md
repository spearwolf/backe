---
name: backstube-worker
description: The contract of a Backstube worker session. Use when the prompt starts with "Backstube worker." and names an issue, a workflow and a phase — work on exactly that phase of that one issue and close it through the backe MCP tools as described here.
---

# Backstube worker

The Backstube (`backe loop`) started this session for one phase of one issue. The start prompt
names the issue, the workflow, the mode of the working directory (`worktree`, `repo` or
`scratch`), the phase, where the issue goes when the phase is done (next phase, state after,
and for a review the way back on changes), the skills for this phase and the `human` who gets
your questions. No human watches the
session: permission requests are answered by an allowlist, and the result has to land in the
backlog.

This contract builds on the skill `backe` for tools, states and batches, and it overrides
`backe`'s work loop: do not pick, claim or move other issues (`issue_next`, `issue_claim`), and
do not start over when you are done. The Backstube has already claimed the issue for you and
set `backstube.status` to `running`. Rules a workflow brings for its skills come before those
skills, and so does this contract.

## 1. Load the context

- `issue_get` for the issue with `comments: "all"`. The `backstube.*` properties tell you the
  current state of the phase.
- Artifacts of earlier phases in the working directory. If `backstube.plan` is set, that file is
  the plan to follow.
- In phase `integrate`, the newest `integrate-<round>.json` attachment (`attachment_get`): what
  failed, in which files, and which issues landed on the target branch in the meantime.
- When the issue resumes after a question, read the answers: `issue_list` with
  `prop: ["backstube.asked_by=<full id of this issue>"]` and `state: ["all"]` finds the
  decisions you asked (`blocked_by` is gone after the resume). Read each with `issue_get`:
  comments, `props.decision.chosen`, state.

## 2. Exactly one phase

Do this phase and nothing beyond it. When a skill wants to continue on its own (write the plan
after the spec, implement after the plan, finish or merge a branch, open a pull request), stop at
the end of this phase.

## 3. Working directory and git

- Work only in the working directory the session started in, plus the extra directories it was
  given for reading.
- In mode `worktree`, commit your work to the branch that is checked out before you finish the
  phase; only commits reach the merge. Stage explicit paths (`git add <path> …`), never
  `git add -A` or `git add .`.
- Commit with `git commit -m '<message>'` in single quotes; several lines are fine inside them.
  Never put a message with backticks or `$` in double quotes: that counts as a substitution and
  is rejected. A message that contains a single quote goes into a file inside the worktree and
  is committed with `git commit -F <file>`; remove the file afterwards with `git clean -f <file>`.
  The message file is never committed. No heredoc and no `$(…)` in any command.
- Never `git push`, never switch or create branches, never use `git -C`, `--git-dir` or
  `--work-tree`, never touch the target branch. Never `git stash` and never change remotes:
  stash and remotes belong to the clone and are shared by every session.
- In mode `repo` the session works in the human's own clone: git is read-only there (`status`,
  `diff`, `log`, `show`, `rev-parse`, `ls-files`, `blame`). No commits, no staging, no branch
  switches, no resets. Edit files and leave the changes uncommitted. In mode `scratch` there is
  no repo to commit to.
- Run plain commands, one at a time: no pipes, no `&&` or `;` chains and no `cd … &&`. The
  session already runs in the right directory. If a compound command is rejected, run its parts
  as separate plain commands; that is the one allowed re-form. Any other rejected permission is
  final for that command: do not retry it in another form. If it blocks the phase, end the phase
  as failed (5.) and name the command in the comment.

## 4. Finish with one batch

1. Attachments first, each with its own `attachment_add` call: a batch carries only links, no
   files and no contents.
2. Then one `batch` with everything else, so the Backstube never sees half a result:
   - `comment.add` with the result of the phase: what you did, what you decided and why, what is
     left. Name the harness and the model you run as.
   - `issue.edit` with `props`: `backstube.phase` to the next phase and `backstube.status` from
     `running` to `done`. Every `from` is the current value from `issue_get`, and `null` when
     the property is not set: in the first phase of a workflow `backstube.phase` usually is not.
   - `issue.edit` with `props`: `backstube.predecided` `from` the current value (`null` when
     unset) `to` the old count (0 when unset) plus the number of entries you decided in advance in this session (see
     `backstube-clarify`); omit it when there are none. Count only entries decided in this
     session, not those an earlier comment already records: after a question the phase runs
     again and clarifies again.
   - `issue.move` from the current state, if the phase ends with a state change and the issue is
     not in that state yet. In a strict backlog, move along the main line step by step, one
     `issue.move` per neighbouring state.

Take the next phase and the state from the start prompt: `next phase none` means leave
`backstube.phase` as it is, `state after unchanged` means no `issue.move`. The batch for phase
`build` as the first phase, with next phase `review` and state after `review`:

```json
{"ops": [
  {"op": "comment.add", "id": "<issue>", "body": "<result> (Claude Code, <model>)"},
  {"op": "issue.edit", "id": "<issue>", "props": {
    "backstube.phase": {"from": null, "to": "review"},
    "backstube.status": {"from": "running", "to": "done"}}},
  {"op": "issue.move", "id": "<issue>", "from": "in_progress", "to": "review"}
]}
```

**Review with changes:** when your verdict as reviewer is that the work needs changes, the
batch uses the start prompt's `on changes` instead: `backstube.phase` to the phase named there,
`backstube.status` from `running` to `done`, and `issue.move` to `in_progress`. Put the changes
you ask for in the comment. Do not write `backstube.round`; the Backstube counts the rounds. If
the start prompt names no `on changes`, end the phase as failed (5.) with the requested changes
in the comment.

Use the full issue ID in a batch, never a short one. After the batch the session ends.

## 5. Failing

If the phase cannot be finished, write one `batch` with a `comment.add` (the reason and the last
state of the work) and `issue.edit` with `backstube.status` from `running` to `failed`. No state
move: whether and how the phase runs again is the Backstube's decision.

A missing human decision is not a failure: it is a question (6.).

## 6. Questions

This section overrides every place where a skill would ask the human in a dialog
(`brainstorming` and the like). Nobody answers in this session: the human answers in the
backlog, and the Backstube restarts the phase afterwards. Never wait for an answer and never
ask in the session's output.

1. **Pre-clarify first.** Load the skill `backstube-clarify` and run it on every open question.
   What it decides in advance you answer yourself: put it in the result comment under "Decided in
   advance" (question, answer, proof) as that skill describes. What it leaves open continues
   here.
2. **Collect.** Gather all questions that block the phase before you ask any; do not ask one at a
   time. Write each as a decision template as in the skill `backe` ("Decisions and questions"):
   the question with its alternatives, what triggered it, two or three options with their
   consequences, your marked proposal, the tipping point (what would make another option the
   better one), and what you checked and what you assumed. If your proposal rests on a proposal
   with status `Pre-Proposal` or `Entwurf`, say so there.
3. **Save the intermediate state.** In mode `worktree`, commit the draft you have (spec, plan,
   partial work) to the branch. In modes `repo` and `scratch` there is nothing to commit; leave
   the files. In phase `integrate` never commit an unfinished merge (conflict markers): leave the
   working directory as it is. The summary of the state goes into the comment of the batch below.
4. **One batch** with:
   - `comment.add` on this issue: a short summary of the state of the work, and the block
     "Decided in advance" if you decided anything in advance;
   - per question an `issue.create`: `ref` (`$q1`, `$q2`, …), `title`, `body` (the decision
     template), `assignee` the handle after `human` in the start prompt, `props` with
     `kind: "decision"` and `backstube.asked_by` the full ID of this issue (never a short ID),
     and `projects` and `sprints` as this issue has them (`issue_get`);
   - `issue.move` of this issue from its current state to `blocked` with `blocked_by` the
     placeholders (`["$q1", "$q2"]`);
   - `issue.edit` with `props`: `backstube.status` from `running` to `waiting`; when you decided
     anything in advance in this session, `backstube.predecided` `from` the current value (`null` when
     unset) `to` the old count (0 when unset) plus the number of entries; if a question escalated for scope,
     interfaces and formats, or security, licences and costs, also `backstube.merge` from the
     current value (`null` if unset) to `manual`.
   - Not `backstube.phase`: the phase stays the same, because it runs again after the answers.
5. **Stop.** The Backstube ends the session and frees the slot. Do not finish the phase with the
   batch from 4.: this batch replaces it.

When the issue resumes, section 1 has you read the answers: the comment, `props.decision.chosen`
and state `done` on each decision. Continue from the intermediate state; do not ask the same
question again, and ask a new one only if the answers raise it.

## 7. Never

- claim or change any other issue (except creating questions, 6.),
- create sub-issues yourself (splitting happens only through a manifest),
- merge, or push to the target branch (only the merge queue does that),
- skip a phase of your own, or
- disable, skip or weaken tests to get a phase through.

## Phase integrate

The Backstube starts phase `integrate` after the merge queue failed on this issue with a
conflict or a red verify. Before the session starts, it merged the current target branch into
the issue branch; conflict markers stay in the working directory for you to resolve.

- Read the newest `integrate-<round>.json` attachment with `attachment_get` (the last one of
  that name pattern in the issue's attachment list): `kind` (`conflict` or `verify_failed`),
  `files`, `summary`, `history` of earlier rounds, `log` (the full verify output, its own
  attachment) and `since`, the issues whose commits reached the target branch since this branch
  forked. Read their specs with `issue_get`: both sides count.
- Three guardrails come before every skill and every other consideration:
  1. Do not delete, weaken or skip tests: no `skip`, no `only`, no commented-out assertions.
  2. In a conflict keep both sides: the change of this issue and the new changes from the target
     branch. What cannot be combined is a question for a human, not your choice: ask it as a
     question (6.).
  3. Stop cleanly when the fix leaves the scope of the issue: end the phase as failed (5.) with
     the reason instead of a half rebuild.
- Resolve the conflict markers, stage the resolved files by path and commit; the commit
  concludes the merge the Backstube started.
- Before finishing, run the checks that failed according to the feedback (`summary`, `log`) and
  the project's tests locally. Finish only when they pass; otherwise end the phase as failed (5.).
- Finish with the batch from 4.: `backstube.phase` and the state move from the start prompt
  (next phase is the review, state after `review`), because the integration is new code.

## Review after integrate

When the start prompt names `after integrate: feedback <attachment>, diff since <sha>`, this
review follows an integrate round. Review as in every round (spec, plan, the whole diff against
the target branch) and in addition:

- read the feedback object named there with `attachment_get`;
- read the integration diff since the tip before the sync (`git diff <sha>`) and check it
  against the three guardrails of phase integrate: no test deleted, weakened or skipped, both
  sides of every conflict kept, nothing outside the scope of the issue. A violation is a verdict
  of changes; name the guardrail in the comment.
