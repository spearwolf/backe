---
name: backstube-clarify
description: Pre-clarification for Backstube sessions. Use before asking a human anything — in a worker session (`backstube-worker`, "Questions") and in a triage session — to answer what the project has already decided, with proof, and to tell what must stay a question.
---

# Backstube clarify

Many questions an agent would ask, the project answered long ago: in a human decision, a
proposal, an ADR, a guardrail. This skill turns such a question into an answer with proof before
anybody asks a human. Run it for every open question of the phase, in the worker itself (in
phase `spec` before the brainstorming) and, with triage, a second time and independently in the
triage session. Both use the rules below.

This skill builds on `backe` for tools and on `backstube-worker` for the contract of the session;
it does not repeat them. It decides only whether a question is answered or stays open. Writing
the question as an issue is the job of `backstube-worker` ("Questions").

## 1. Sources, searched in this order

1. Human decisions in the project: `issue_list` with `prop: ["kind=decision"]`,
   `state: ["done"]` and `project: ["<project of the issue>"]`. Only a decision a human closed
   counts. An answer a triage gave never does.
2. Proposals with status `spezifiziert`, `in Umsetzung` or `gebaut`. Which one rules a statement
   is decided by the responsibilities and the precedence rule in the proposal index.
3. ADRs with status `akzeptiert`, only inside their scope.
4. Goals, non-goals and guardrails of the masterplan.
5. Spec and plan in the branch, context files and README, conventions in the code.
6. The issue itself with its comments (`issue_get` with `comments: "all"`).

The layout follows the project harness: `docs/proposals/` with an index, `docs/adr/`,
`docs/masterplan/`, `ROADMAP.md`. A repo with another layout names it under
`repos.<name>.sources` in the host config, which a session does not see yet. When the layout is
unknown, look in the repo's context files and README for where proposals, ADRs and the
masterplan live; if they name nothing, only sources 1, 5 and 6 remain.

The order is a search order, not a precedence rule. When two binding sources (1 to 4) contradict
each other, do not pick one: escalate.

## 2. Decided in advance

A question is decided in advance only if the answer follows necessarily from a source and you
can prove it: file and section, ADR number or decision ID. "Obvious" or "the code mostly does it
this way" is not enough. Your own confidence is no threshold; the rules here carry the load, and
confidence is at most an extra filter. If in doubt, it is a question.

## 3. Always open

These are never decided in advance; each one becomes a question:

- What a source expressly leaves open: open decisions of a proposal, the open decisions of the
  roadmap, a proposal with a tipping point that has not been decided yet.
- What only a proposal with status `Pre-Proposal` or `Entwurf` says. It supports the proposal in
  your decision template, it is no answer.
- Contradictions between binding sources that responsibilities and precedence rule do not
  resolve, and every answer that would contradict an ADR inside its scope.
- **Mandatory escalation, whatever the sources say:** questions that change the scope of the
  issue, contradict or extend a human decision, or ask for taste without a precedent (product,
  UX, naming towards the outside).
- **Mandatory escalation where no binding source decides:** public APIs, data formats and
  migrations; security, licences, costs, dependencies and external services. If a specified
  proposal or an ADR already fixes it, the answer is implementation, not a new decision.

When a question escalates because of scope, interfaces and formats, or security, licences and
costs, `backstube.merge` becomes `manual` on the work issue. The worker sets it in its question
batch (`backstube-worker`, "Questions", item 4); do not write it earlier with a single
`issue_update`, the batch's `from` would no longer match. Triage sets it on the work issue named
in `backstube.asked_by` of the question.

## 4. Record it and object to it

Write every decision in advance as a block in the result comment:

```
Decided in advance
- Question: <the question>
  Answer: <the answer>
  Proof: <file and section | ADR number | decision ID>
```

In phase `spec` the same entries also go into the spec as a section "Constraints" at the start
of the spec, with a proof per item. The review checks the proofs; as reviewer, a proof that does
not carry the answer is a finding (verdict changes), not a new issue. The count of the entries
you decided in this session goes to `backstube.predecided` as `backstube-worker` describes it.

A human who objects to a decision in advance creates a `kind: decision` in the project. Once it
is `done` it is source 1 from the next phase on. Work already built on the old answer is found by
the review: as reviewer, check every "Decided in advance" entry and "Constraints" item also
against human decisions that came after it; a contradiction is a finding (verdict changes), and
the build that follows brings constraints, spec and plan in line with the decision first.
