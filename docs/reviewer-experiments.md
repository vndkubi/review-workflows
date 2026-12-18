# Reviewer experiments

Use an experimental profile when you want to compare one change to the
review process. For a routine review, keep the default profile and follow
[Review one pull request](reviewer-implementation.md).

In **New review**, enable **Reviewer mode (pilot)** and choose a
**Reviewer profile**. Check the workers and limits. A study starts a new
attempt. The B7 record profiles require a diff-only review.

This example runs B7.3 with four workers. Replace `OWNER/REPO` and
`NUMBER` with your own repository and PR number. The command calls the
configured model.

```sh
node src/cli/arw.js review --repo OWNER/REPO --pr NUMBER --reviewer --study B7.3 --workers 4 --max-calls 32 --minutes 30
```

The last two options are the defaults. Use `--input-budget` for a soft input
limit. To remove all three session limits, replace all limit options with
`--unbounded`. In the dashboard this requires an explicit checkbox. Provider
limits, tool timeouts, analysis bounds and validation rules still apply.

## Reading a result

The record workflow below applies when ARW classifies a PR as large and
plans chunks. Smaller PRs use the regular technical packets even with B7.3
selected. Check the plan before comparing repair behavior.

* **B7** splits large technical reviews into tasks. The runtime tracks file and
  caller records separately. Check the eligible and skipped files, unresolved
  callers, analysis scope and outstanding tasks alongside the findings.
* **B7.1** shortens repeated instructions and schemas. The runtime resolves
  local references against the task and checks evidence against frozen sources.
* **B7.2** retains rejected finding drafts for targeted repair. A draft
  stays outside the accepted findings until validation succeeds.
* **B7.3** saves valid field repairs between attempts. A stale draft hash
  cannot overwrite newer work. Possible duplicates in the same task remain
  visible for human review. A warning does not merge the claims.

[B7.4](reviewer-b74.md) keeps the large-PR record workflow and also covers
ordinary technical packets and rebuttals. Select **B7.4 · Targeted repair &
grouped grep** or use `--study B7.4`. The frozen study overrides the default
JSON recovery and MCP formatting with recovery on and grouped grep. Only
caller explanations with isolated errors qualify for a note patch. Caller
checks during a turn are advisory. Expand **Repair calls** for the breakdown
by cause, including unsuccessful repairs. A transport retry is a separate
provider event. Local recoveries count accepted responses, not measured
savings. Missing telemetry cannot prove that a check ran.

[B7.5](reviewer-b75.md) is opt-in through the profile selector or
`--study B7.5`. It adds scoped search hints, lossless grouping before a
truncated grep tail and per-worker read history. A technical packet may reuse
a checked caller note from the same attempt. An isolated link error can trigger
a link-only repair. Rebuttals get their identity from the runtime. All three
paths still require validation. Inspect unresolved checks in the summary.

[B7.5.1](reviewer-b751.md) also checks for a single repeated directory
block in a viewpoint quote. A corrected packet must pass validation.
Transport retries consume session limits while preserving the logical
repair allowance. See **Repair calls** for a separate retry count.

A complete run can report defects. A partial run with no findings leaves
unanswered questions. Read the evidence before recording a local decision
in the [Reviewer workflow](reviewer-implementation.md).

## Repeating selected tasks

Open **Task benchmark** and select a PR with a sealed current Reviewer attempt.
Use B7.1 sources for saved chunk tasks (for example `T1.1`). For independent
technical packets (for example `T1,T2`), use a B7.4, B7.5 or B7.5.1 diff-only
source and select B7.5 or B7.5.1. The packet count includes files, callers and checks. Only a
fully validated packet earns credit. This subset excludes dependent work,
votes, rebuttals and synthesis.

Check the source revision, choose the
task IDs, profile and workers, and confirm unbounded execution. The benchmark
runs against that historical snapshot and writes under `runs/benchmarks/`.
It does not replace the current PR review or record a decision.

For a chunk repeat, keep the source, selected tasks, execution settings and workers
fixed. Save the template as UTF-8 JSON in a private directory, then replace
each null group with a human label. Give equivalent claims the same label
across runs. Keep the digests intact.

```sh
node scripts/reviewer-stability.js --template DIR_A DIR_B
node scripts/reviewer-stability.js LABELS.json DIR_A DIR_B
```

For two **full study attempts**, use their attempt directories instead.

```sh
node scripts/reviewer-study.js ATTEMPT_A ATTEMPT_B
```

The comparison checks compatibility and flags unmatched findings by hash.
Exit code 2 means `HOLD`. Inspect the unmatched claims and incomplete work
before drawing conclusions. Token totals include cached input and reasoning
tokens within input and output respectively. Compare elapsed time separately
from summed worker time. Repeated claims measure agreement. Precision and
recall require independent labels.

### Compare reviews on the dashboard

For side-by-side inspection and archives from separate runs directories,
see [Compare two sessions](review-analysis.md#compare-two-sessions).

### Review analysis

See [Gaps, Feedback and Quality & cost](review-analysis.md) for label
definitions, task costs and limits on what the metrics establish.

[Documentation index](README.md)
