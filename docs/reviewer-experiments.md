# Reviewer experiments

For a full review, select a PR in the dashboard, open **Reviewer profile**
and choose **B7.3 · Incremental repair**. Check the worker count and limits
before starting. Standard review remains the default. Studies always start
a fresh diff-only attempt. They cannot take a ticket or continue a prior run.

The equivalent CLI command for a bounded study is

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

Open **Quality → Compare reviews** or follow **Compare reviews** on a
Reviewer report. Pick two attempts for the same PR. The page reads completed
and partial attempts under the configured runs directory. This is a local,
read-only diagnostic. It never runs a model or records a decision.

For attempts in separate runs directories, create an offline archive.
Use a new file named `review-comparisons.json` at the root of the dashboard's
runs directory. For example, in PowerShell from the repository root,

```powershell
$env:ARW_RUNS_DIR = Join-Path $PWD '_study/compare'
node scripts/reviewer-corpus.js "$env:ARW_RUNS_DIR/review-comparisons.json" ATTEMPT_A ATTEMPT_B
node src/cli/arw.js ui --no-open
```

Replace the placeholders with attempt directories. The exporter checks
frozen inputs, patch, validation, packet hashes, reports and ledger against
the recorded result. It refuses duplicate attempts and existing output
files. Keep the archive private because it includes source quotes.
The checksum detects edits after export. Live checkout freshness and
current approval eligibility are outside this historical view.

Matching requires identical head, merge base and patch. The dashboard
suggests pairs using overlapping evidence on the same revision, claim
terms, identifiers and triggers. Inspect the original quotes before
accepting a suggestion. Changed means the proposed pair differs in
severity, state or category. Missing and New describe the two reports.
An unsuccessful counterpart task produces a coverage gap. Ambiguous
overlaps stay separate. Other members of a cluster remain available in
its details. Review costs with missing usage are lower bounds.
The strict study comparison above remains the benchmark gate.

### Review analysis

Open **Quality → Review analysis** and select a session. The same view
is linked from each side of Compare reviews and from Reviewer reports.
Re-export older archives to include check evidence, caller locations
and task-level costs.

- **Gaps** groups the original validation messages by task and likely
  cause. Expand the evidence and assigned callers. Source links use the
  recorded revision. Suggestions never change check results. Verify the
  current PR separately before making a decision.
- **Feedback** saves local labels, notes and missed findings under
  `review-assessments/` in the configured runs root. Entries bind to the
  repository, PR, head, attempt, report digest and finding hash. Reload
  before saving if another tab changed the assessment. These files are
  private. They cannot approve a review, publish a comment or update
  rejection memory.
- **Quality & cost** shows precision among explicitly confirmed and
  false-positive labels. A missed finding is a reviewer report, not an
  independently labeled recall denominator. Decision time requires a
  bound REVIEW record at capture. Failed dispatches with zero placeholders
  leave totals incomplete. Task costs include their repairs. The final
  wait shows how long the last call ran alone before synthesis, not a
  forecast of savings.
