---
name: backstube-worker
description: The contract of a Backstube worker session. Use when the prompt starts with "Backstube worker." and names an issue, a workflow and a phase — work on exactly that phase of that one issue and close it through the backe MCP tools as described here.
---

# Backstube worker

The Backstube (`backe loop`) started this session for one phase of one issue. The start prompt
names the issue, the workflow, the mode of the working directory (`worktree`, `repo` or
`scratch`), the phase, where the issue goes when the phase is done (next phase, state after,
and for a review the way back on changes), the skills for this phase, the `human` who decides
and, when it is active, the `triage` that gets your questions first, the `sprint` the Backstube
works through when that sprint has a goal, and, depending on the
phase, the split limits, an active gate and the process choices of the workflow. No human
watches the session: permission requests are answered by an allowlist, and the result has to
land in the backlog.

This contract builds on the skill `backe` for tools, states and batches, and it overrides
`backe`'s work loop: do not pick, claim or move other issues (`issue_next`, `issue_claim`), and
do not start over when you are done. The Backstube has already claimed the issue for you and
set `backstube.status` to `running`. Rules a workflow brings for its skills come before those
skills, and so does this contract.

## 1. Load the context

- `issue_get` for the issue with `comments: "all"`. The `backstube.*` properties tell you the
  current state of the phase.
- When the prompt names a sprint (`sprint <slug>`), `sprint_get` with that slug: `body` is the
  sprint goal. It is context in every phase: it says where the sprint is heading, the issue sets
  the scope. Work the sprint wants beyond the issue is not yours to add.
- Artifacts of earlier phases in the working directory. If `backstube.plan` is set, that file is
  the plan to follow.
- In phase `integrate`, the newest `integrate-<round>.json` attachment (`attachment_get`): what
  failed, in which files, and which issues landed on the target branch in the meantime.
- After a question, the answer reaches you in one of two ways: as the tool result of
  `AskUserQuestion` while the session waited (6.), or, when the session was parked and resumed, in a
  follow-up prompt of the resumed session, `Backstube resume. Your questions were answered while the
  session was parked: …`. Continue from there; do not ask the same questions again. An entry
  `still open (<id>)` means the human let the phase go on without answering: the question is still
  open in the backlog. Do not ask it again with `AskUserQuestion`; continue with what you can do
  without it. If the phase cannot go on without that answer, follow steps 2 to 4 of 6. "Without
  `AskUserQuestion`": save the intermediate state, write the batch without `issue.create` and
  with `blocked_by: ["<id>"]`, then stop; the phase starts fresh after the answer. When the human
  vetoed an answer, the prompt says `The human vetoed the answer to "<q>" ("<old>") and decided
  "<label>", note: "<n>"` (`("not answered")` when the old answer was `invalid`): revise what you
  built on the old answer, then continue the phase.
- Only when the phase started fresh after a question (the session could not be resumed, the question
  came through the backlog after the Plan gate or on a harness without `AskUserQuestion`), read the
  answers from the backlog: `issue_list` with `prop: ["backstube.asked_by=<full id of this issue>"]`
  and `state: ["all"]` finds the questions you asked (`blocked_by` is gone after the resume). Read
  each with `issue_get`: `answer` (`chosen`, `own`, `reason`), state. A question on `rejected` was
  invalid: its comment says why, and you continue without it. When the human vetoed a triage answer,
  the question is open again or answered anew; the old answer is the field `answer` of the
  transition comment.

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

1. Attachments first (such as `split.json`), each with its own `attachment_add` call: a batch
   carries only links, no files and no contents.
2. Then one `batch` with everything else, so the Backstube never sees half a result:
   - `comment.add` with the result of the phase: what you did, what you decided and why, what is
     left. Name the harness and the model you run as.
   - `issue.edit` with `props`: `backstube.phase` to the next phase and `backstube.status` from
     `running` to `done`. Every `from` is the current value from `issue_get`, and `null` when
     the property is not set: in the first phase of a workflow `backstube.phase` usually is not.
   - `issue.edit` with `props`: `backstube.choices`, when you made process choices in this
     phase (Process choices).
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
(`brainstorming` and the like). You do not decide open questions yourself: what the project has
already decided, the triage finds; the rest goes to the human. The sprint goal changes nothing
about that: what follows necessarily from it is a constraint (Workflow superpowers), what it
leaves open is still a question.

1. **Ask with `AskUserQuestion`** wherever a skill would ask the human. Collect what blocks the
   phase right now into one call with up to four questions; do not ask one at a time. With more
   than four, ask the four that block most; the rest follows after the answers. Give each
   question two to four options with a one-line description, so that someone without your context
   can choose. Never ask in the session's output.
2. **Save the intermediate state** first. In mode `worktree`, commit the draft you have (spec,
   plan, partial work), so a fresh start finds it. In modes `repo` and `scratch` there is nothing
   to commit; leave the files. In phase `integrate` never commit an unfinished merge (conflict
   markers): leave the working directory as it is.
3. **Context last.** Immediately before the call, write two to five sentences in your reply:
   where you are, what the question blocks, what you already checked. The Backstube keeps only
   the text written since your last tool call and puts it into the issue as the worker context
   of each question, so no other tool call may come between these sentences and `AskUserQuestion`.
4. **No pre-clarification.** Do not run `backstube-clarify` to answer open questions and write no
   "Decided in advance" block; `backstube.predecided` is not yours to write. Process choices stay
   yours (Process choices), and in phase `spec` you still collect the binding constraints
   (Workflow superpowers).
5. **The answer** is the tool result: the label of the chosen option, the text of the custom
   field (a free answer or a note), `Not answered: <reason>` when the question was invalid (no
   answer is needed; go on without it), `Withdrawn: <reason>` when it became moot, or
   `Still open: <id>` when the human let the phase go on without answering it (handle it like
   `still open (<id>)` in 1.). The session may wait for a long time; if no answer comes, the
   Backstube parks it and resumes it with the answers in a follow-up prompt (1.). Continue from
   the intermediate state, and ask a new question only if the answers raise it.
6. **Approvals never go through `AskUserQuestion`.** The plan gate and a change to ADRs, the
   masterplan or the proposal index (Proposal) go through the question batch below, which
   replaces the finish batch (Plan gate), not through a question of the session.

**Without `AskUserQuestion`** (a harness without elicitation) the session cannot wait; the
question goes through the backlog and the Backstube restarts the phase afterwards. Never ask in
the session's output.

1. **Collect.** Gather all questions that block the phase before you ask any. Write each as a
   decision as in the skill `backe` ("Decisions and questions"), so that someone without your
   context can decide it:
   - the body: the question with its alternatives, what triggered it, the tipping point (what
     would make another option the better one), and what you checked and what you assumed. If
     your proposal rests on a proposal with status `Pre-Proposal` or `Entwurf`, say so there.
   - `decision.options`: two or three options as a list of
     `{"key": "<key>", "title": "<one line>", "consequence": "<one to three sentences>"}`; a key
     has letters, digits, `-` and `_`, at most 24 characters.
   - `decision.recommended`: the key of your proposal.
   - `decision.own: true`: a question accepts a free answer of the decider besides the options.
2. **Save the intermediate state** as described under "Save the intermediate state" above; the
   summary of the state goes into the comment of the batch below.
3. **One batch** with:
   - `comment.add` on this issue: a short summary of the state of the work;
   - per question an `issue.create`: `ref` (`$q1`, `$q2`, …), `title`, `body` (the decision
     template), `type: "decision"`, `decision` (`options`, `recommended`, `own: true`),
     `props` with `backstube.asked_by` the full ID of this issue (never a short ID), and
     `projects` and `sprints` as this issue has them (`issue_get`). When the start prompt names
     a `triage`, the question goes to it: `assignee` the handle after `triage`. Without
     `triage` it goes to the human: `assignee` the handle after `human`.
     The triage decides what the project's sources settle and hands the rest to the human;
     either way, you get the answer the same way (1.);
   - `issue.move` of this issue from its current state to `blocked` with `blocked_by` the
     placeholders (`["$q1", "$q2"]`);
   - `issue.edit` with `props`: `backstube.status` from `running` to `waiting`.
   - Not `backstube.phase`: the phase stays the same, because it runs again after the answers.
4. **Stop.** The Backstube ends the session and frees the slot. Do not finish the phase with the
   batch of section 4: this batch replaces it. When the issue resumes, section 1 has you read the
   answers.

**A later objection contradicts an earlier answer.** The human objects to an answer decided in
advance (a "Decided in advance" entry from an earlier phase, or a "Constraints" item) with a
comment on this issue, possibly after work was built on that answer. Nobody asks
you to go back; the review finds it:

- As reviewer, check every "Decided in advance" entry in the comments of this issue and every
  "Constraints" item of the spec against the objections of the human on this issue, including
  those written after the entry. A contradiction is a finding like an error in the code: the
  verdict is changes, and the comment names the objection and the entry it contradicts.
- In `build` after such a review, first bring the "Constraints", the spec and the plan in the
  branch in line with the objection and commit that, then change the code to match.

## 7. Never

- claim or change any other issue (except creating questions, 6.),
- create sub-issues yourself (splitting happens only through a manifest),
- merge, or push to the target branch (only the merge queue does that),
- skip a phase of your own, or
- disable, skip or weaken tests to get a phase through.

## Phase intake

Phase `intake` checks the issue before work flows into it: load the skill `backstube-intake` and
end the phase with one of its three results.

## Process choices

After the skills, the start prompt lists the process choices of the workflow as
`Process choices: <entry> | <entry> | …`. When a skill asks one of these questions, answer it
yourself by its entry; it is no question to the human:

- `<q> = <v> (issue)`: the value on the issue applies.
- `<q> = <v> (fixed)`: always `<v>`.
- `<q> recommended, values <values>, default <d>`: follow the option the skill marks as its
  recommendation; without one, take `<d>`.
- `<q> ask, values <values>`: ask it like any other question (6.), with these values as options.
- `, note: <note>` after an entry belongs to the value that applies, or to the default: follow it.

`<values>` reads `<v> (<skills>) / <v> (<skills>)`: each value with the skills it loads. Write
only a listed value. A skill words its options its own way; take the value whose skills are the
ones the chosen option leads to (an option that says "use executing-plans" is the value with
`executing-plans`), never the skill's label.

Record each choice of this phase that is not on the issue yet: in the finish batch an
`issue.edit` with `props` `backstube.choices` `from` the current value (`null` when unset) `to`
that object with your choices added (`{"execution": "subagent"}`), keeping the values already
there. In the result comment name question, choice and origin (the skill's recommendation, the
default, or the value on the issue). Only the listed questions are process choices: every other
question a skill asks, above all every design question from `brainstorming`, stays a question
(6.), even when the skill marks a recommendation.

## Workflow superpowers

These rules come before the superpowers skills.

- **Overrides.** What `using-git-worktrees` and `finishing-a-development-branch` would ask, the
  fixed process choices `worktree` and `finish` answer with their notes: the worktree exists
  already, and merging happens only through the merge queue. `brainstorming` does not hand over
  to `writing-plans` on its own: phase `spec` ends with the committed spec.
- **Phase `spec`.** Before `brainstorming` asks its first question, collect the binding
  constraints for the issue from the sources of `backstube-clarify` and put them at the start of
  the spec as a section "Constraints", with a reference per item (file and section, ADR number,
  decision ID, or the sprint slug for what follows necessarily from the sprint goal). `brainstorming` then asks only what the constraints do not decide; what a source
  expressly leaves open becomes a question (6.), not a constraint. Commit the spec under
  `docs/superpowers/specs/` in the branch and put a short summary in the result comment.
- **Phase `plan`.** `writing-plans` writes one plan or a plan set under `docs/superpowers/plans/`
  (Plan or plan set) and asks the process choice `execution`.
- **Phase `build`.** Implement the plan in `backstube.plan`, otherwise the plan in the branch.
  With a proposal reference, the build also brings the proposal up to date (Proposal). After a
  review that found a contradicting decision, first bring constraints, spec and plan in line
  with it (6.).
- **Phase `review`.** Besides spec, plan and diff, check the proof of every "Constraints" item
  and every "Decided in advance" entry, also against decisions that came later (6.), and with a
  proposal reference whether the updated
  current state of the proposal matches the diff. A proof that does not carry its answer is a
  finding like an error in the code: the verdict is changes.

## Plan or plan set

Phase `plan` gets the limits in its start prompt:
`, split: at most <plan_tasks> tasks per plan, at most <split_parts> parts`. Write a plan set
instead of one plan when the spec holds more than one increment that passes `verify` on its own
and can stand on its own in the target branch, or when a single plan would need more than
`<plan_tasks>` tasks. This criterion applies however `writing-plans` would cut on its own. Each
plan of the set is one such increment, sized for one build session and building on the plans
before it; a set has at most `<split_parts>` plans. An issue implements at most one plan.

For a plan set:

1. Commit every plan of the set in the branch.
2. Attach the manifest with `attachment_add` (`name: "split.json"`, the manifest as `json`)
   before the finish batch:

   ```json
   {"source": "plans", "parts": [
     {"key": "p1", "title": "<title>", "plan": "docs/superpowers/plans/<plan 1>.md"},
     {"key": "p2", "title": "<title>", "plan": "docs/superpowers/plans/<plan 2>.md",
      "depends_on": ["p1"]}
   ]}
   ```

   Per part `key`, `title` and `plan` (the repo-relative path in the branch); `depends_on` (keys
   of other parts), `repo` and `workflow` are optional. When no part has `depends_on`, the order
   of the list is a chain.
3. Finish with the batch from 4.; the comment lists the plans. Do not ask the plan gate question:
   the Backstube asks once for the whole set and creates the sub-issues.

A single plan needs no manifest: a manifest with one part is no split.

## Plan gate

When the start prompt of phase `plan` carries `, gate plan`, the plan gate is active. At the end
of a single plan, ask "Approve the plan?" as a decision through the question batch of 6. (the part
without `AskUserQuestion`; never through `AskUserQuestion`) with the options `approve`, `revise`
(the human adds a hint what to change) and `cancel`, the plan committed. It is an approval of the
human, also with a triage: `assignee` the handle after `human`, and `decision` with these three
options, `recommended: "approve"` and without `own`; nothing decides it in advance.

When the phase runs again after the answer, read `answer.chosen` (1.):

- `approve`: finish with the batch from 4.
- `revise`: revise the plan by the hint in `answer.reason`, commit it, and ask again.
- `cancel`: one batch with `comment.add`, `issue.edit` with `props`: `backstube.status` from
  `running` to `null`, and `issue.move` from the current state to `on_hold`. `backstube.phase`
  stays `plan`, so a later resume starts phase `plan` again.

## Proposal

When the issue carries `backstube.proposal`, the proposal at that path is the spec; in
`superpowers` the start prompt of `build` and `close` names `project-harness-dev-docs` for it.
The status values in the head of a proposal are the German ones of the project harness.

- **Spec without a duplicate.** Phase `spec` writes no second spec: the spec refers to the
  sections of the proposal the issue implements and holds only what is missing there, the cut
  of the issue, constraints from further sources and the answers to what the proposal leaves
  open. Open decisions of the proposal become questions (6.), not constraints.
- **Every build** brings, in the same branch, the current state of the proposal up to what it
  built and sets the status to `in Umsetzung` with a status sentence that names what stands.
- **Completion** at the end of the unit: status `gebaut` when the proposal is fully implemented
  with it, otherwise a status sentence; tick off finished entries of the roadmap; move what
  carries from spec and plans into the proposal; delete the files of this issue under
  `docs/superpowers/`. For an issue with a single plan its build does this. For a split issue
  phase `close` of the parent does it; a part of a split issue leaves it to the parent.
- **Limits.** No session changes ADRs, the masterplan, the responsibilities or the precedence
  rule of the proposal index, and only the human sets the status `spezifiziert`. If a change is
  needed there, commit your draft in the branch and ask through the question batch of 6. (as for the Plan
  gate, never through `AskUserQuestion`), with the draft's path in the body. Consolidating
  proposals is a job of its own.

## Phase close

The Backstube starts phase `close` for a split issue with a proposal reference once all its
parts are done; it leads to `merge` with state `review`.

- Do the completion from Proposal for the whole unit. The spec and plans of this issue are its
  files under `docs/superpowers/`; `issue_list` with `parent` shows the parts and their
  `backstube.plan`.
- Commit in the branch and finish with the batch from 4. The result goes through the merge
  queue as a docs job; its closing batch writes the comment on the parts and `done`.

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
