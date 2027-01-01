# Evaluate a review configuration

Start with a question and use the least expensive source of evidence
that can answer it. A fresh clone excludes private cases and scorecards.

| Question | First step | Cost and writes |
| --- | --- | --- |
| What was measured? | `eval list`, then `eval show RUN_ID` | Read saved scores offline |
| Did one finding receive credit twice? | [Audit and diagnose a run](eval-diagnostics.md) | Read saved evidence offline |
| Which work could change the result? | [Audit a corpus](review-quality.md) | Write local reports and potentially private review samples offline |
| Did a change affect review quality? | [Compare paired runs](#prepare-cases-and-compare-runs) | Comparing saved runs is offline. Collecting new runs uses model calls. |
| How do I exercise the scorer without private cases? | [Build Java controls](#build-the-offline-java-security-controls) | Create isolated local fixtures offline |

Run commands from the ARW root. Replace uppercase placeholders with local
IDs. The CLI uses `evals/` unless you set `ARW_EVAL_DIR`. Check the selected
corpus and its health warnings before spending quota.

```bash
node src/cli/arw.js eval cases
node src/cli/arw.js eval list
```

Use the same pinned cases for both configurations. Keep the model, effort
and worker count fixed when testing a runtime change. Include clean controls
to measure false alarms. Record the cases, controls, repeats, intended
comparison and budget before starting. Separate ticket-backed and diff-only
results. A model call can transmit code and consume provider quota.

## Build the offline Java security controls

From the ARW root, use a shell with `ARW_EVAL_DIR` unset for the default
`evals/security-study/` directory. To use a different location, set it to a
dedicated empty directory. Never point the builder at your regular eval corpus.

```bash
node scripts/security-benchmark.js build
node scripts/security-benchmark.js verify
node scripts/test.js test/security-benchmark.test.js
```

The first command creates 12 local Git repositories, case files and a portable
manifest. Repeating it verifies an existing manifest. It refuses an unrelated
non-empty directory. After an interrupted build or a fixture change, use a fresh
empty directory to keep the old data intact. The case files contain absolute
local paths, so rebuild them on each machine. Keep generated data out of Git.

| Check | Paired examples | Contract |
|---|---|---|
| CK-SC-1 | Ledger, Roster | Require both access conditions |
| CK-SC-2 | Catalog, Schedule | Keep the template and value separate in an inert plan |
| CK-SC-3 | Receipt, Enrollment | Omit private fields from logs and public errors |

Each pair shares a base commit. One head has a single expected defect, the other
has a clean control with a specific false alarm label. Only one head is present
in each repository. The manifest links the pairs without exposing labels in the
Java source. The verifier checks the pinned content, label locations and selection
of the target check under the current checklist and check limit. A mismatch exits
nonzero. The test suite uses simulated findings and, with a JDK, checks the Java
contracts separately from the scorer.

These commands run offline without a model. A selected check only establishes
assignment. Synthetic scoring tests do not measure reviewer recall or precision.
Six clean controls fall below the corpus health recommendation of 15.
When a finding matches a negative label and also triggers a clean alarm,
new scorecards count it once in effective false positives. Both individual
counters still include it. Older scorecards lack overlap data and retain
their original totals until rescored.

The templates describe data contracts without an actual database or web server.
The default benchmark location is separate from the regular eval directory.
For later inspection, set `ARW_EVAL_DIR` to the built directory in a temporary
shell and use `node src/cli/arw.js eval cases`.

## Measure the Java controls with Luna

Build the offline controls first. Run these commands manually from the ARW root.
Only the second command in this block starts model jobs and consumes quota.
Replace PILOT_ID with the ID from the live run.

```bash
node scripts/security-pilot.js prepare
node scripts/security-pilot.js run --live
node scripts/security-pilot.js report --pilot PILOT_ID
```

Preparation checks the M3 manifest, case definitions and pinned Git objects.
The pilot uses Codex with `gpt-6-luna`, maximum effort, one worker and the
small PR path. It runs pairs 1, 3, 5, 2, 4 and 6, alternating which side runs
first. It never submits a GitHub review. The default evaluation directory is
`evals/security-study`. Set `ARW_EVAL_DIR` only for an independent build of the
same corpus. Keep the tool and fixture revisions fixed throughout the pilot.

Each case allows up to 12 model calls including the preflight. Each pair has
thresholds of 600,000 input tokens including cached input and 30,000 output
tokens. The second case gets the remaining input allowance. The controller
checks receipts between cases. An active case can exceed the token threshold.
The pilot stops on budget exhaustion, quota, invalid evidence, incomplete
usage or a failed review. A miss or false alarm is retained and the pilot
continues. A new live command starts a new pilot and spends new quota.

To continue a pilot that stopped at a token threshold, explicitly opt in to
advisory token limits for every remaining case. This can spend substantially
more tokens. The 12-call ceiling per case, quota and evidence stops still apply.

```bash
node scripts/security-pilot.js resume --live --allow-token-overrun --pilot PILOT_ID
```

This creates a separate checkpoint, verifies the earlier scorecards and
receipts, and skips their completed cases. The tool digest, corpus, labels,
model and case order must match. The original checkpoint stays intact.
Use the new pilot ID for the combined report. Resuming the original checkpoint
again would repeat the remaining cases and consume additional quota.
An advisory run interrupted before starting a case by an unrelated dashboard
commit can also continue if only dashboard source and web tests changed.
An invalid or attempted review cannot be retried this way.

Each case has its own eval scorecard. Local checkpoints and reports live under
`_study/arw-m4/<id>/`. The report command replays the checkpoint offline.
Only validated cases contribute to scoring. An incomplete pair has no pair
accuracy result. A stop can leave partial cost data. The preflight receipt
records no model name, so its tokens count but the total price may be unknown.

Inspect the case-level diagnosis and raw evidence before attributing a miss.
Label matching uses evidence locations and keywords. A missing-test suggestion
can match a negative label without raising a clean defect alarm. Inspect the
separate question and test gap counts before interpreting precision or pair
accuracy as defect detection quality. Report unlabelled findings
separately. Wilson intervals describe this small synthetic sample only.
A single pass cannot establish repeatability or security in production.

## Prepare cases and compare runs

A case combines a commit range with labels. Keep it under `evals/cases/<id>.json`
and out of Git because it points at your own clone.

```json
{
  "id": "discount-boundary",
  "repo": "/path/to/shop",
  "base": "3f2a91c", "head": "8be04d7",
  "expected": [
    { "id": "E1", "path": "src/main/java/com/acme/OrderService.java", "lines": [8, 12],
      "keywords": ["1000000", "boundary"], "severity_at_least": "P2" }
  ],
  "not_expected": [
    { "id": "N1", "path": "billing/fees.py", "keywords": ["float"], "why": "rates are display-only" }
  ]
}
```

### Collect and score one case

The JSON above illustrates the format. Use an actual clone, its pinned
commits and independently verified labels. Alternatively, create a case
from a saved review with recorded feedback or rejections. Check the case
ID printed by `eval cases`. The following commands write local case data.

```bash
node src/cli/arw.js eval add --repo your-org/shop --pr 123
node src/cli/arw.js eval cases
```

**Live evaluation.** Replace `CASE_ID` with one validated case ID. Omitting
`--case` selects the corpus. Use separate run IDs for the two configurations
and hold all other inputs fixed.

```bash
node src/cli/arw.js eval run --case CASE_ID --config single-agent --label baseline
node src/cli/arw.js eval run --case CASE_ID --config multi-agent --label candidate
```

**Offline comparison.** Find both directory IDs with `eval list`. Use the
run IDs, which can differ from the labels. Inspect the stored scorecard
and [trace any newly missed label](eval-diagnostics.md#trace-a-miss).

```bash
node src/cli/arw.js eval show BASELINE_ID
node src/cli/arw.js eval compare BASELINE_ID CANDIDATE_ID
```

`compare` scores stored artifacts against the current case definitions in
memory. It pairs case IDs and repeat numbers. Read the exclusions before
the totals. Incomplete, unmatched and incompatible rows can disappear from
the paired comparison. An exit code of 1 flags a newly missed expected
label in an included pair. Exit 0 alone cannot establish improvement.

When `tool_sha256` differs, the default comparison withholds paired
statistics. For an intentional comparison across tool revisions, append
`--allow-tool-diff` and retain the `tool_changed` warning. Treat these
statistics as descriptive. The [comparison code](../src/lib/eval.js)
averages repeats within cases and [resamples paired cases](../src/lib/eval-stats.js)
for the 95% bootstrap intervals on candidate minus baseline. Report distinct
case and repository counts, excluded repeats, uncertainty, calls and elapsed
time. Repeating one case does not provide independent PRs.

### Correct a label deliberately

Preserve the original labels and scorecards first. `eval label` changes a
case after adjudication. `eval rescore` rewrites the saved scorecard. These
commands need no model. For example, after verifying a false positive
in a particular repeat, replace the IDs and repeat number below.

```bash
node src/cli/arw.js eval label --run RUN_ID --case CASE_ID --finding FINDING_ID --repeat 1 --as fp
node src/cli/arw.js eval rescore RUN_ID
```

## Compare review modes

| `eval run --config` | Question |
| --- | --- |
| `raw-prompt` | What does a direct model prompt return? |
| `single-agent` | What can one reviewer find in the whole diff without planning, seams, red team or synthesis? |
| `free-review` | What do independent whole-PR reads find without planned units or review-item grading? |
| `multi-agent` | Which checks add value under the selected pipeline settings? Inspect the actual plan and receipts. |

For free review, `ARW_REVIEW_MODE=free-review` or `arw review --free-review`
uses the lenses in `ARW_HUNT_LENSES` plus a plain review. The
[stage matrix](../config/baselines/matrix-stages.json) instead compares
one raw prompt with three multi-agent configurations varying full-flow
analysis and hotspot voting. Check the actual cell definitions first.

**Live matrix example.** A time budget is checked between units of work.
An active case can exceed it. Only run a matrix within an agreed budget.

```bash
node src/cli/arw.js eval matrix --file config/baselines/matrix-stages.json --label stages --budget-hours 6
```

**Offline analysis.** Use `node src/cli/arw.js eval yield RUN_A RUN_B`
with the saved run IDs. It groups calls, input tokens, shell commands,
findings and unique label hits by stage, including planning, plain, free,
business, technical, seam, red team and synthesis. A label found only by
one stage identifies a candidate for investigation. Dropping a stage can
change downstream work. The `reads` count measures commands per call and
cannot establish comprehension.

### Handle quota interruptions

An evaluation can wait for a reported reset within
`ARW_EVAL_QUOTA_WAIT_HOURS` (default 6) and retry the interrupted case
using valid packets. An unknown or distant reset can stop the run and
matrix. Inspect `stopped` and `quota_waits` in the scorecard and report
unrun cases separately. `eval resume RUN_ID` can spend additional quota
on unfinished work. Check the original inputs and remaining budget first.

### Interpret label matches

- A standard label checks code location with up to three lines of slack.
  Keyword matching searches the title, current behavior, proposed change
  and impact, requiring one keyword by default or the label's `min_keywords`.
  Human-linked anchors and approximate labels have separate matching paths.
  Inspect match confidence before treating a hit as a verified defect.
- **Recall** divides expected labels found by scored expected labels.
  `NO_RESULT`, drift and unverified inputs can leave gaps outside this
  denominator. Retain their execution costs and count the missing cases.
- **Labelled precision** divides true findings by true plus known false
  findings among visible results. Withdrawn and folded duplicates are
  excluded. Without negative labels or graded findings, leave this metric
  unknown. Report unlabelled findings, clean alarms and withdrawals separately.

The dashboard's **Evaluations** page can run cases, label findings and
compare runs. `ARW_EXECUTOR_MODULE` replaces the executor with trusted host
code. Tests using [a scripted executor](../test/fixtures/fake-review-executor.js)
exercise the harness without measuring a live model.

[Offline diagnostics](eval-diagnostics.md) · [Quality audit](review-quality.md) · [Documentation index](README.md)
