# Design note on handing work between roles

This November 2026 proposal explored how a product owner, developer and
reviewer could work from the same requirement. The
[original design and research sources](https://github.com/vndkubi/review-workflows/blob/32af87c94285084b6e1867ac2e09fee3a918f5ef/docs/sdlc-room.md) include the
full Vietnamese discussion and prompt drafts. This page describes a
proposal. ARW does not provide a shared development room.

## Where the proposal meets the current workflow

A ticket says a refund cannot exceed the amount paid. The product owner
must decide whether that limit includes prior partial refunds. A developer
needs that answer before choosing a data model. A reviewer needs the same
answer to judge the change. Passing a summary between roles can lose the
question before anyone resolves it.

The design proposed keeping the question next to its source. Each role
would pass a small artifact to the next person and identify the revision,
remaining questions and person responsible for the next decision.

| Stage | What the next person needs | Status in ARW |
| --- | --- | --- |
| Requirements | Acceptance criteria, source quotes and unresolved rules | [Ticket and SPEC workflow](review.md#how-arw-turns-a-ticket-into-checks) |
| Planning | Inputs tied to a revision and proposed checks | [Read-only handoff](assurance.md#inspect-a-handoff) |
| Design and implementation | An approved design, owned files and a change set | Proposed extensions. The handoff grants no write permissions. |
| Review | A pinned diff, evidence, coverage and a decision | [Reviewer mode](reviewer-implementation.md) |

## Questions for a future experiment

Compare one existing ticket workflow with a version that passes a
structured handoff. Keep the ticket, repository and acceptance criteria
fixed. Record how many open questions disappeared without an answer,
how often the next person had to reopen the original ticket and how
long the review took. Count aborted work and disagreements as well.

A reviewer should be able to trace a decision back to the exact rule.
If the ticket or source changes, ask for a fresh decision on the changed
artifact. An earlier approval cannot answer a new question.

[Documentation index](README.md)
