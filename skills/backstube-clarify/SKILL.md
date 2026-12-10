---
name: backstube-clarify
description: Source check for Backstube sessions. Use in a triage session, and in phase `spec` of a worker session for the constraints — to answer what the project has already decided, with proof, to tell what must stay a question, and to prepare an escalation for the human.
---

# Backstube clarify

Many questions an agent would ask, the project answered long ago: in a proposal, an ADR, a
guardrail. This skill turns such a question into an answer with proof before a human is asked. It
belongs to the triage session, which checks every question of a bundle independently of the
worker, and to the collection of constraints in phase `spec` of a worker session. A worker does
not run it to answer its own questions: it asks (`backstube-worker`, "Questions"), and the triage
checks. The triage has leeway for what stays open here; `backstube-triage` says how much. When
the triage cannot answer a question, this skill also says how to prepare it for the human (5.).

This skill builds on `backe` for tools and on `backstube-worker` or `backstube-triage` for the
contract of the session; it does not repeat them. It decides whether a question is answered or
stays open and prepares what stays open. Writing the outcome is the job of `backstube-triage`.

## 1. Sources, searched in this order

1. Proposals with status `spezifiziert`, `in Umsetzung` or `gebaut`. Which one rules a statement
   follows from the responsibilities and the precedence rule in the proposal index.
2. ADRs with status `akzeptiert`, only inside their scope.
3. Goals, non-goals and guardrails of the masterplan.
4. Spec and plan in the branch, context files and README, conventions in the code.
5. The issue itself with its comments (`issue_get` with `comments: "all"`).
6. The goal of the sprint the start prompt names (`sprint <slug>`): `sprint_get` with that slug,
   the goal is `body`. Without a sprint in the prompt there is no such source, whatever sprints
   the issue belongs to.

Answered decisions of other issues are no source, whoever answered them: an answer settles its
own question, not later ones. What holds in the project stands in proposals and ADRs.

The layout follows the project harness: `docs/proposals/` with an index, `docs/adr/`,
`docs/masterplan/`, `ROADMAP.md`. A repo with another layout says so in its context files
(`CLAUDE.md`, `AGENTS.md`) or README: look there for where proposals, ADRs and the masterplan
live; if they name nothing, only sources 4 to 6 remain.

The order is a search order, not a precedence rule. When two binding sources (1 to 3) contradict
each other, do not pick one: escalate.

The sprint goal says where the sprint is heading. It grounds a proposal the way the goal of the
issue does, it is not a binding source (those are sources 1 to 3), and it
never widens the scope of the issue: what the sprint wants beyond the issue is work for another
issue. What follows necessarily from it is still a constraint in phase `spec`. When the issue and
the sprint goal contradict each other, do not pick one: a worker asks, the triage escalates
(`backstube-triage`, 5.).

## 2. Decided in advance

A question is decided in advance only if the answer follows necessarily from a source and you
can prove it: file and section, ADR number, decision ID, or the sprint slug for what follows
from the sprint goal. This is the strict measure of the
constraints in phase `spec`; the triage answers by the wider measure of `backstube-triage` (4.).
"Obvious" or "the code mostly does it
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
  issue, contradict or extend an answer the human gave for this issue, or ask for taste that no
  proposal or ADR grounds (product, UX, naming towards the outside).
- **Mandatory escalation where no binding source decides:** public APIs, data formats and
  migrations; security, licences, costs, dependencies and external services. If a specified
  proposal or an ADR already fixes it, the answer is implementation, not a new decision.

## 4. Record it and object to it

A constraint of phase `spec` is recorded in the spec; an entry from an earlier phase of the issue
from before this change still reads as follows in the comments; review and triage still read
such entries, nobody writes new ones:

```
Decided in advance
- Question: <the question>
  Answer: <the answer>
  Proof: <file and section | ADR number | decision ID>
```

In phase `spec` the binding constraints go into the spec as a section "Constraints" at the start
of the spec, with a proof per item. The review checks the proofs; as reviewer, a proof that does
not carry the answer is a finding (verdict changes), not a new issue.

A human who objects to a decision in advance says so in a comment on the issue. The objection
overrides the entry from the next phase on; a rule beyond this issue belongs in a proposal or an
ADR. Work already built on the old answer is found by the review: as reviewer, check every
"Decided in advance" entry and "Constraints" item also against objections on the issue that came
after it; a contradiction is a finding (verdict changes), and the build that follows brings
constraints, spec and plan in line with the objection first.

## 5. Prepare an escalation

A question the triage escalates gets a body the human can answer without prior knowledge. Write it
in English, in this order:

1. **Question** in one sentence, worded so that it is clear without the history; the worker's
   wording below it.
2. **Background:** the goal of the asking issue, where the worker stands, and what the sources
   already settle, each with proof (path and section, ADR number, decision ID, sprint slug).
3. **Why it goes to the human:** the rule of the mandatory escalation, or the source that is
   missing.
4. **Options:** per option the reasons for and against, and the impact: what changes, which
   parts are affected, whether and how expensively the choice can be reversed later. The short
   form of the impact goes into `decision.options[].consequence`.
5. **Recommendation** with its reasoning (`decision.recommended`) and the tipping point: what
   would overturn it.

Keep the sections "Worker context" and "Asked in" of the body below the template. Sharpen
options, never rename or reorder them: the worker gets the label of the chosen option back
as the answer. An option the sources suggest and the worker lacks goes under "Recommendation" as an
answer of its own, not into the options.
