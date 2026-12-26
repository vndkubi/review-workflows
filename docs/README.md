# ARW documentation

Start with the [Product Foundation](product/README.md) for product direction, capability evidence and priorities.
See [autonomous engineering](autonomous-engineering.md) for experiment ownership, checkpoints and release boundaries.

Start with [Setup](setup.md) if you have a new checkout. Commands written
as `arw` use `node src/cli/arw.js` from the repository root.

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

## Understand a report

- [Architecture](architecture.md) follows data from intake to the report
  and identifies which files to inspect when a job fails.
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
| The team needs additional review rules | [Configuration](configuration.md) |
| A request exceeds the context window or returns incomplete JSON | [Model output and context limits](model-settings.md) |
| A worker retries a quote or a graph link | [Evidence repair](evidence-repair.md) |
| A review stops before the final report | [Interrupted sessions](reviewer-implementation.md#recover-an-interrupted-session) |

## Evaluate a change to ARW

Start with [Evaluation](evaluation.md) for a new comparison. For saved
results, [diagnose one miss](eval-diagnostics.md) or
[audit a corpus offline](review-quality.md). A fresh clone excludes private
runs, scorecards and labels.

| Study | Methods and records |
| --- | --- |
| Reviewer profiles and task benchmarks | [Experiment guide](reviewer-experiments.md) · [Reliability checks](reviewer-reliability-plan.md) · [Appsmith results](reviewer-results.md) |
| Incremental repairs | [B7.4](reviewer-b74.md) · [B7.5](reviewer-b75.md) · [B7.5.1](reviewer-b751.md) |
| Repeated context and token estimates | [Lean benchmark](lean-benchmark.md) · [Context experiments](context-lab.md) · [Recorded measurements](context-lab-results.json) |
| Java review experiments | [Methods and results](java-execution-review.md) |
| Learning from feedback | [Hypothesis and feedback experiments](hypothesis-feedback.md) |

## Contribute

Read [Contributing](../CONTRIBUTING.md) for test commands and private
data handling. See [Git hooks](hooks.md), [maintainer workflows](skill-candidates.md),
[questions for an investigation](evaluation-prompts.md) and
[repair planning](fix-prompts.md) for specific tasks.

## Historical research

These documents record proposals and observations at earlier revisions.
Use the workflow guides above to check what the current CLI supports.

- [Review scoring and repeatability](review-improvement-plan.md)
- [Designing for multiple repositories](repo-agnostic-review-research.md)
  and the [architecture study (Word)](Repo-Agnostic%20Code%20Review%20Architecture.docx)
- [Enterprise readiness audit](enterprise-readiness-audit.md)
- [Handoffs between product, development and review](sdlc-room.md)

[Project overview](../README.md)
