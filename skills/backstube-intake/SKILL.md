---
name: backstube-intake
description: The intake check of a Backstube issue. Use in a worker session whose start prompt names phase `intake` — decide whether the issue can proceed, has to be split into parts, or needs a question to the human, and write exactly that result.
---

# Backstube intake

Phase `intake` checks an issue before any work flows into it. It is not a triage: intake checks
work, a triage answers questions. This skill builds on `backstube-worker` for the contract of
the session (context, finish batch, failing, questions) and on `backe` for tools and batches; it
does not repeat them. Intake writes no code: it checks, and its result goes to the backlog.

## 1. Read the issue

`issue_get` with `comments: "all"`: body, comments, `repos`, properties. Look for three things:
the goal, the scope, and acceptance criteria that can be checked.

## 2. Exactly one result

| Result | When | Write |
| --- | --- | --- |
| `proceed` | Goal, scope and checkable acceptance criteria can be told from the issue | The finish batch (`backstube-worker`, 4.); its comment states the acceptance criteria as you understand them |
| `split` | The issue is too big for one session, or it touches several repos | `split.json` (3.), then the finish batch; its comment lists the parts. The Backstube carries out the split |
| `ask` | The requirements are unclear or contradict each other, and the issue does not tell | A question to the human (`backstube-worker`, 6.) |

- **`ask` for what stays unclear.** Judge only whether goal, scope and checkable acceptance
  criteria can be told from the issue; reading a proposal it refers to in order to understand it
  is fine. Whatever stays unclear or contradictory is a question (`ask`, `backstube-worker` 6.):
  you do not look for answers in the sources and decide nothing in advance; the triage (`backstube-clarify`) settles
  what the sources decide. If nothing stays unclear, the result is `proceed` or `split`.
- `proceed` and `split` take next phase and state from the start prompt like every finish batch.
- An issue that is split carries no code itself. It ends with phase `close` once all its parts
  are done.

## 3. The manifest

For `split`, attach the parts with `attachment_add` (`name: "split.json"`, the manifest as
`json`) before the finish batch; a batch carries no attachments.

```json
{
  "source": "intake",
  "parts": [
    { "key": "p1", "title": "Session data model", "body": "<what this part delivers>" },
    { "key": "p2", "title": "Session API", "body": "<what this part delivers>",
      "depends_on": ["p1"] }
  ]
}
```

- Per part: `key`, `title` and `body` are required; `depends_on` (keys of other parts), `repo`
  and `workflow` are optional. Without `repo` and `workflow` a part takes those of this issue.
- The `body` becomes the description of the sub-issue; give each part its goal, scope and
  acceptance criteria.
- Name every dependency in `depends_on`. In an intake manifest, parts without `depends_on` are
  independent and may run in parallel.
- The limits come from the start prompt,
  `, split: at most <plan_tasks> tasks per plan, at most <split_parts> parts`. Intake uses
  `<split_parts>`; `<plan_tasks>` is the measure of phase `plan`.
- The Backstube checks the manifest before it writes anything: keys unique, dependencies only on
  existing keys and without a cycle, no more parts than the limit. An invalid manifest fails the
  phase.
- A manifest with exactly one part is no split. If the issue fits one session, the result is
  `proceed`.
