# ARW documentation

[Get started](setup.md) · [Choose a workflow](#choose-a-workflow) · [Read a report](reviewer-handbook.md) · [Troubleshoot](#configure-and-troubleshoot) · [Develop ARW](development.md) · [Research](studies.md)

Try the [sample PR](../README.md#quickstart) without an account. Run commands from the ARW checkout. In these guides, `arw` means `node src/cli/arw.js`.

## Choose a workflow

| I want to… | Start here | Where the result goes |
| --- | --- | --- |
| Try a review without an account | [Demo](../README.md#quickstart) | An isolated dashboard with sample data |
| Inspect staged changes without a model | [Offline checks](offline-checks.md) | Terminal, JSON or a GitHub Actions summary |
| Review a local diff with a model | [Local review](review.md#review-local-changes) | A private report under `runs/prs/` |
| Review an entire committed snapshot | [Repository review](repository-review.md) | A local report under `runs/repositories/` |
| Pick one GitHub PR and decide locally | [Reviewer mode](reviewer-implementation.md) | A separate session for that PR |
| Turn a ticket into checks or prepare a GitHub draft | [Standard PR review](review.md) | A ticket, local report or pending review |
| Compare two sessions, explain gaps or rate a finding | [Review analysis](review-analysis.md) | Local comparisons and feedback |
| Choose a ticket, pasted SPEC or code only | [Prepare a standard PR](pr-preparation.md) | Scope and requirements for each PR |
| Check a stage against a team policy | [Stage checks](stage-check.md) | A local or CI verdict on a JSON artifact |
| Trace a write across two revisions | [Business discovery](business-discovery.md) | A saved source analysis |
| Check a CI report against a review | [Test results](test-results.md) | A comparison bound to a revision |
| Keep source after removing a worktree | [Retain excerpts](retain-evidence.md) | Saved code excerpts |

## Follow a standard PR from input to decision

1. [Extract a ticket](requirements.md) or [choose the source of intent](pr-preparation.md).
2. [Start the review](review.md#review-a-github-pr) and [inspect the plan](pr-preparation.md#inspect-a-running-review).
3. [Read a finding](dashboard.md#read-a-finding) and [trace its callers](caller-analysis.md).
4. [Preview comments](review.md#read-the-result-before-publishing) or stop with a local report. [Review operations](review-operations.md) covers feedback, costs and optional automation.

## Understand a report

Start with the **[Reviewer handbook](reviewer-handbook.md)**. It walks through a boundary change, the difference between execution and approval, and [what to do when a review stops](reviewer-handbook.md#when-a-review-stops).

- [Architecture](architecture.md) follows data from intake to the report
  and identifies which files to inspect when a job fails. [Workflow architecture](workflow-architecture.md) compares the other entry points.
- [Requirement traceability](assurance.md) explains risk dimensions,
  rule tables and the read-only implementation handoff.
- [Flow, Impact and Explorer](flow-impact-explorer.md) traces callers.
  [Finding evidence](behavioral-impact.md) connects changes to observable
  outcomes and explains what static analysis leaves unknown.
- [Java semantic analysis](java-ast-analysis.md) covers compiler setup,
  analysis depth and fallback behavior.

## Configure and troubleshoot

| Problem | Reference |
| --- | --- |
| A provider or local clone is missing | [Install and connect a repository](setup.md) · [Assistant setup](../AI-SETUP.md) |
| The checkout may contain payment data | [Restricted mode](payment-data.md) · [Payment BYOK](../AI-SETUP.md#payment-byok) |
| The team needs additional review rules | [Configuration](configuration.md) |
| A request exceeds the context window or returns incomplete JSON | [Model output and context limits](model-settings.md) |
| A worker retries a quote or a graph link | [Evidence repair](evidence-repair.md) |
| A review stops before the final report | [Identify the status by command](reviewer-handbook.md#when-a-review-stops) · [Recover a Reviewer session](reviewer-implementation.md#recover-an-interrupted-session) |

## Evaluate a change to ARW

Start with [Evaluation](evaluation.md) for a new comparison. For saved
results, [diagnose one miss](eval-diagnostics.md) or
[audit a corpus offline](review-quality.md). A fresh clone excludes private
runs, scorecards and labels.

For past experiments, use the [study guide](studies.md#match-the-study-to-the-decision).
It connects Reviewer profiles, repairs, context benchmarks, Java analysis
and feedback to their methods, results and known limitations.

## Contribute

The [developer guide](development.md) maps commands and modules to focused tests.
Read [Contributing](../CONTRIBUTING.md) for test commands and private
data handling. See [Git hooks](hooks.md), [maintainer workflows](skill-candidates.md),
[questions for an investigation](evaluation-prompts.md) and
[repair planning](fix-prompts.md) for specific tasks.

## Product and research

- [Product Foundation](product/README.md) records direction, [capabilities](product/CAPABILITY_MAP.md), [metrics](product/PRODUCT_METRICS.md) and the [roadmap](product/ROADMAP.md).
- [Research index](research/INDEX.md) links the evidence and counterexamples behind proposed work.
- [Studies](studies.md) shows how to interpret results and record a new comparison. [Autonomous engineering](autonomous-engineering.md) covers experiment ownership and release boundaries.

## Historical research

These documents record proposals and observations at earlier revisions.
Use the workflow guides above to check what the current CLI supports.

- [Review scoring and repeatability](review-improvement-plan.md)
- [Designing for multiple repositories](repo-agnostic-review-research.md)
  and the [architecture study (Word)](Repo-Agnostic%20Code%20Review%20Architecture.docx)
- [Enterprise readiness audit](enterprise-readiness-audit.md)
- [Handoffs between product, development and review](sdlc-room.md)

[Project overview](../README.md)
