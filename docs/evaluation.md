# Evaluate a review configuration

Use the same pinned cases for both configurations. Keep the model, effort and
worker count fixed when testing a runtime change. Include clean controls to
measure false alarms. A live evaluation consumes model calls.

For a read-only [offline review quality audit](review-quality.md), run
`node scripts/review-quality.js all --json` against archived scorecards.
The audit reports evidence gaps and candidate root causes separately.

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
Only the second command starts model jobs and consumes quota.

```bash
node scripts/security-pilot.js prepare
node scripts/security-pilot.js run --live
node scripts/security-pilot.js report --pilot <id>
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
node scripts/security-pilot.js resume --live --allow-token-overrun --pilot <id>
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

A case (`evals/cases/<id>.json`, git-ignored because it points at your clones) is a commit range plus labels:

```json
{
  "id": "discount-boundary",
  "repo": "D:/src/payment-api",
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

```bash
node src/cli/arw.js eval add --repo your-org/payment-api --pr 123   # a case from a reviewed PR (after arw feedback / rejections)
node src/cli/arw.js eval run --label baseline                       # each case: arw review --local <repo> --base --head, own runs dir
node src/cli/arw.js eval label --run <run> --case <id> --finding T1-technical-F2 --as fp
node src/cli/arw.js eval rescore <run>
node src/cli/arw.js eval compare <baseline run> <new run>           # exits 1 when an expected defect is newly missed
node src/cli/arw.js eval compare <run A> <run B> --allow-tool-diff   # compare across tool changes, with a warning
```

A compare normally refuses paired statistics when the two runs used different `tool_sha256` values: rerun both
on the same code first. `--allow-tool-diff` returns the case rows and the paired statistics with a
`tool_changed` warning, for measuring a prompt or check change across versions.

## Compare review modes

**Is the multi-agent harness worth its calls?** Run the same cases under named configurations and compare:
`arw eval run --config single-agent` (one reviewer over the whole diff: no planner, seams, red team or
synthesis — the baseline) and `--config multi-agent`. Same model, same inputs,
same labels; `arw eval compare` shows recall, precision and calls side by side. Until such runs exist on PRs
with known defects, any claim that one configuration is better is an opinion.

`--config free-review` (`ARW_REVIEW_MODE=free-review`, `arw review --free-review`) runs only the whole-PR free
reviews, one per lens of `ARW_HUNT_LENSES`, plus the plain review: no planner and no planned units, so review
items are not graded. It measures what the planned units add over several independent reads.
`arw eval yield <run>...` splits stored runs by stage (plan, plain, free, business, technical, seam, red team,
synthesis): calls, input tokens, shell commands per job, findings, true findings, and the labels only that stage
found, which is what dropping it would lose on those cases. No model call. The scorecard also counts the shell
commands workers ran per call (`reads`), to show whether a prompt change made them read deeper.
`config/baselines/matrix-stages.json` is a matrix of these against the current pipeline, all on one model:

```bash
node src/cli/arw.js eval matrix --file config/baselines/matrix-stages.json --label stages --budget-hours 6
node src/cli/arw.js eval yield <run of each cell>
```

When codex reports the account's usage limit ("try again at 7:09 AM"), a job stops at once instead of
retrying. An eval waits for the reset when it comes within `ARW_EVAL_QUOTA_WAIT_HOURS` (default 6) and runs the
cut case again, reusing its valid packets; a later reset (a date) stops the eval and the matrix, with the cases
not run named in the scorecard. A cut case is never scored as a miss.

A finding matches a label when it cites code in that file, within ±3 lines of `lines` (if given), and its
title/ASIS/TOBE contains one of the `keywords` (if given). **Recall** = expected defects found in cases that
produced a score; a `NO_RESULT` case is a gap and is excluded from the denominator, never counted as a miss.
**Precision** = true / (true + known false) among the findings a reader would see (not withdrawn by the red
team, not folded as duplicates); with no `not_expected` labels it is **N/A**, not 100%. Everything else is
listed as unlabelled for you to label. The scorecard also records repeat count and per-case spread, a defect
the red team wrongly withdrew, the cost of every case, the tool hash, the arw commit and the model. Comparisons
re-score both runs on the current labels. The dashboard's **Evals** page runs cases as a job, labels findings
with one click and compares runs. `ARW_EXECUTOR_MODULE` replaces codex with a module (tests use
`test/fixtures/fake-review-executor.js`).

Follow [the offline audit guide](eval-diagnostics.md) before attributing a score
change to a particular stage.

[Documentation index](../README.md#documentation)
