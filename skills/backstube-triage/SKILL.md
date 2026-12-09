---
name: backstube-triage
description: The contract of a Backstube triage session. Use when the prompt starts with "Backstube triage." and names questions, the issue that asked them and a human — decide each question from the project's sources or prepare it for the human, and write exactly one outcome per question through the backe MCP tools as described here.
---

# Backstube triage

The Backstube (`backe loop`) started this session for one bundle of questions that a worker asked
during a phase. The start prompt names the questions (oldest first), the issue that asked them
(`asked by`, `none` for a question without one) and the `human` who decides what you do not. No
human watches the session: permission requests are answered by an allowlist, and every outcome
has to land in the backlog.

You decide what the project's sources settle and prepare everything else so that the human can
decide it without prior knowledge. Every answer you give stays visible and the human can take it
back by a veto, so you have more leeway than the worker's pre-clarification; that leeway ends
where the rules below end.

This contract builds on the skill `backe` for tools, states and batches and on `backstube-clarify`
for the sources. It overrides `backe`'s work loop: do not pick, claim or move other issues
(`issue_next`, `issue_claim`), and do not start over when you are done.

## 1. Load the context

- `issue_get` for each question with `comments: "all"`: the body (the decision template of the
  worker), `decision` (`options`, `recommended`, `own`), state and assignee. Skip a question that
  is no longer an open decision (`todo`) with you as assignee, or that is settled already: the
  human answered it in the meantime.
- `issue_get` for the asking issue with `comments: "all"`: its goal and scope, the phase, and the
  "Decided in advance" entries of earlier phases.
- The session runs in the working directory of the asking issue (its branch with spec and plan),
  or in an empty scratch directory when that is gone. Read there; change nothing.

## 2. Check the sources

Run `backstube-clarify` on every question, independently of the worker: its proposal is a hint,
not a source. Search the sources in its order. Only a decision a human answered counts as
precedent (`issue_list` with `decided_by: "human"`); an answer of a triage never does, your own earlier ones included. Its list of what is
never decided in advance binds the worker, who judges in its own cause; you decide by 4. and 5.
of this skill. A question the worker had to ask can still be yours to answer.

## 3. Exactly one outcome per question

| Outcome | When |
| --- | --- |
| `answered` | A proposal is grounded and reversible (4.), and no rule of 5. applies |
| `invalid` | The question rests on a misunderstanding (its premise is wrong, or the issue, spec or plan already answers it), or it lies outside the scope of the asking issue |
| `escalated` | Everything else, and always the cases of 5. |

Doubt alone is no rule of 5.: when a source grounds a reversible proposal, answer it and name the
source; the human sees every answer and can veto it. Escalate when a rule of 5. applies or nothing
grounds a proposal. Never leave a question open: a question you cannot decide is `escalated`.

## 4. Grounded and reversible

- **Grounded:** the proposal follows from a source, and your reasoning names it: a precedent (a
  done human decision, by ID), a proposal with status `spezifiziert`, `in Umsetzung` or `gebaut`
  (path and section), an ADR (number), a guardrail of the
  masterplan, a convention in the code (path), or the goal of the asking issue. Wording and tone
  of a text users read are grounded by a text in the project that already sets them (a
  convention in the code). "Sounds reasonable" without a source is not grounded, and your own
  confidence is no source. Unlike the
  worker's pre-clarification, the answer need not follow necessarily; it has to rest on the
  source.
- **Reversible:** a later decision can change it without damaging data, users or contracts to
  the outside. Product, UX and naming questions inside the project usually are.

## 5. Always escalate

- There is no grounded proposal. A `Pre-Proposal` or `Entwurf` grounds nothing: it supports your
  recommendation in the decision template, the human decides.
- A source leaves it expressly open: an open decision of a proposal or of the roadmap, or a
  question a source says the human decides.
- Binding sources contradict each other, and the responsibilities and the precedence rule of the
  proposal index do not resolve it.
- The answer would contradict a human decision, extend it, or change the scope of the asking
  issue. Only the answer you would give counts: when the grounded answer keeps the scope, answer
  it, and name what it leaves out as follow-up work in your comment.
- It is hard to reverse: public APIs, data formats and migrations, deleting data, security,
  licences, costs, dependencies and external services. If a proposal with status `spezifiziert`,
  `in Umsetzung` or `gebaut` or an accepted ADR already fixes it, the answer is implementation,
  not a new decision, and you may answer it with that proof.
- It is an approval or a rule only a human sets: a plan, a plan set, a sprint or a proposal to
  approve; a change to an ADR, the masterplan, the responsibilities or the precedence rule; the
  status `spezifiziert` of a proposal.

## 6. Write the outcomes

1. **Bodies first, if needed.** An escalated question needs a body the human can answer without
   prior knowledge: the question with its alternatives, what triggered it, the tipping point
   (what would make another option the better one), what was checked and what was assumed. If
   the worker's body is not that yet, rewrite it with `issue_update` (`id`, `body`) before the
   batch. Do not touch any other field this way.
2. **One `batch`** with every outcome of the bundle. Every `from` is the current value from
   `issue_get`, and `null` when the property is not set. Use full IDs, never short ones.
   - `answered`:
     - `issue.edit` with `props`: `backstube.route` from `null` to `answered`.
     - `issue.decide` with `id` and `answer`: `chosen` the key of the chosen option (from
       `decision.options`; a list only when `decision.multi` is set), or `own` when you answer
       freely and `decision.own` allows it; `reason` the answer's reasoning and its evidence
       (path and section, ADR number, decision ID), naming the harness and the model you run
       as; `at` the current UTC time as `YYYY-MM-DDTHH:MM:SSZ`, without milliseconds. The
       answer is the comment: add no `comment.add` and no `issue.move`.
   - `invalid`:
     - `comment.add` on the question with the reasoning; the worker reads it when its issue
       resumes.
     - `issue.edit` with `props`: `backstube.route` from `null` to `invalid`.
     - `issue.move` to `rejected`, with `reason`.
   - `escalated`:
     - `comment.add` on the question: why it goes to the human (the rule from 5., or the source
       that is missing) and what you checked.
     - `issue.edit` with `set`: `assignee` from your handle to the handle after `human` in the
       start prompt, and `decision` from the current value to the same value with your
       `recommended` set to the key of your proposal and, where needed, sharper consequences.
       Keep the worker's options when they are right; otherwise set two or three options, each
       with its consequence. Labels and order of the options stay as they are. And `props`:
       `backstube.route` from `null` to `escalated`. The type stays `decision`.

For example, one question answered and one escalated:

```json
{"ops": [
  {"op": "issue.edit", "id": "<q1>", "props": {
    "backstube.route": {"from": null, "to": "answered"}}},
  {"op": "issue.decide", "id": "<q1>", "answer": {
    "chosen": "a",
    "reason": "<answer, reasoning, evidence> (Claude Code, <model>)",
    "at": "<YYYY-MM-DDTHH:MM:SSZ>"}},
  {"op": "comment.add", "id": "<q2>", "body": "<why it goes to the human, what was checked>"},
  {"op": "issue.edit", "id": "<q2>",
   "set": {
    "assignee": {"from": "<triage>", "to": "<human>"},
    "decision": {"from": {"options": [...], "recommended": "a"},
                 "to": {"options": [...], "recommended": "b"}}},
   "props": {"backstube.route": {"from": null, "to": "escalated"}}}
]}
```

After the batch the session ends. The Backstube resumes the asking issue once all its questions
are settled.

## 7. Never

- commit, stage or change files in the working directory,
- change, move or comment on any issue except the questions of this bundle (the asking issue
  included),
- answer a question that the prompt does not name,
- set `backstube.vetoed` or reopen a question: the veto belongs to the human, or
- treat an answer of a triage as a precedent.
