# Hypothesis review and developer feedback

These experiments are off by default. They do not approve a review, publish a comment,
or train a model. Developer feedback, blind benchmark labels and approved reminders
have separate stores.

## Review

Use the multi-agent pipeline with Java business checks and semantic context at
analysis level `diff`. Set `ARW_HYPOTHESIS_REVIEW=on` and
`ARW_HYPOTHESIS_RULES=H01` (comma-separated, also accepts H02 and H03).

| Rule | Candidate | What the reviewer checks |
| --- | --- | --- |
| H01 | Callback mutation with an allocation origin | Shared state, possible overlap, missing protection, observable failure |
| H02 | Throw site with JV06 | Exceptional path, absent recovery, observable failure |
| H03 | Callback mutation and a later source read | Async launch, premature read, missing ordering, observable failure |

H01 now separates a failure during the write from a downstream effect of losing a
value. Either can establish harm. A no-op consumer cannot clear the write branch.
A determinate write answer must cite the write site. This structural check cannot
establish that the explanation is semantically correct.

Static candidates do not prove runtime ordering. Absence of a candidate does not
establish safety. Check the Java analysis gaps and activation count before drawing
conclusions. One reviewer answers each assigned site. Evidence indices start at zero
within that answer. Unsupported answers go through packet repair. Unknown conditions
can remain unresolved and appear as verification gaps. Use the dashboard summary or
the report to inspect checks. A valid packet can still reach the wrong conclusion.

## Developer feedback

In Findings, expand Developer feedback. Saving here records a local judgement only.
The separate Reject action still updates rejection memory. GitHub read-back still
uses `arw feedback --repo owner/name --pr 123`. For local judgements use:

```powershell
node src/cli/arw.js feedback record --repo owner/name --pr 123 --finding T1-technical-F1 --label valid --reason "Caller reproduces the failure"
node src/cli/arw.js feedback list --repo owner/name --pr 123
node src/cli/arw.js feedback propose --min-runs 2
node src/cli/arw.js feedback approve <proposal-id> --text "Check scheduler guarantees before inferring overlap."
node src/cli/arw.js feedback hints
node src/cli/arw.js feedback disable <hint-id>
```

Labels are `valid`, `false_positive`, `duplicate`, `missing_evidence`, `out_of_scope`
and `unsure`. The local history retains revisions and hashes. A changed context
requires a new assessment. Proposals use the latest eligible assessment of linked
hypotheses across at least two distinct PRs and heads. Review the reasons before
approving. Only enter a short general reminder. Never include a patch, answer,
private data or benchmark labels. Approval is repository-scoped unless explicitly
using `--global`.

Set `ARW_FEEDBACK_HINTS_FILE` to the absolute file reported by approval (default
under the runs directory in memory/approved-hints.json). Use a dedicated trusted
file. Keep it unchanged through a trial. Set `ARW_FEEDBACK_HINTS=on` to enable
matching reminders. At most three reminders of 200 UTF-8 bytes each are selected.
The checksum detects drift, it does not authenticate a person. Do not use snapshots
from untrusted sources. Keep blind packs and all private review data outside Git.

## First H01 development pair, 2026-12-13

On Appsmith #39971, trial h01v1 compared the same three units with and without
one shared-write obligation. Each arm made four calls, had no repairs and missed
E1. The control used 837,786 input tokens in 414,094 ms. H01 used 1,110,205 in
681,758 ms. Both budgets were exceeded. No clean control or larger trial followed.
Neither arm produced a finding, so precision is unknown.

The technical reviewer identified shared state, possible overlap and missing
protection. Its answer about observable failure cited the downstream consumer
without establishing safety of the write itself. The original validator accepted
this. The separate write and consumer checks above were introduced afterwards.
Offline replay rejects that incomplete answer. No Luna gain has been demonstrated
for the revised checks. One pair does not establish typical overhead.

## Benchmarks

Point `ARW_EVAL_DIR` at the local Java corpus and set `ARW_JAVA_HOME` to a suitable JDK.
All commands below are dry runs until explicitly given `--run`. Use `--resume` for
an interrupted trial and `--report` to read existing cells.

```powershell
node src/cli/arw.js eval cases
node scripts/java-review-matrix.js fast-hypothesis --trial h01v1
node scripts/java-review-matrix.js fast-hypothesis --trial h01v1 --clean
node scripts/java-review-matrix.js pilot-hypothesis --trial p1
node scripts/java-review-matrix.js pilot-feedback --trial p2
node scripts/java-review-matrix.js pilot-combined --trial p3
node scripts/java-review-matrix.js holdout-hypothesis --trial p4
```

To inspect either arm or create a fast blind pack from the two completed run IDs:

```powershell
node scripts/hypothesis-audit.js <A-id> <B-id> --blind <new-external-directory>
```

Share only items.json, labels.json and reasons.json with the judge. The coordinator
records verified root mappings by blind ID in roots.json after the blind review.
Repeat the audit command to produce judgements.json. Pass that file to the fast
report with `--judgements`. For a clean pair use a separate blind directory and
copy the completed target judgements.json into it before converting the clean
decisions. Both scorecard keys are required. The audit also reads prompt bytes,
usage, repairs, activation and linked matches directly from local artifacts.

Fast mode uses the Appsmith and Jersey cases and judgement format described in
[Java execution review](java-execution-review.md). Only a verified rescue opens
the clean pair. A clean case with no H01 site checks general regression only.
Stop after this pair. Do not start the larger matrix automatically.

Pilot modes select eight verified development PRs. A is control, B adds hypotheses,
C adds approved hints, D enables both. Use `--repeat 3` for stability. Holdout
uses three repeats and twenty verified PRs with repository isolation. Arm order
alternates between pairs. Check the JSON and Markdown in the evaluation directory.
For matrix reports supply `--judgements <new-directory-outside-repo>` to create
a blind pack. Give the judge items.json and labels.json only. Use tp, fp or an empty
label for unresolved findings. Optional groups.json maps blind IDs to confirmed
duplicate groups. Preserve one judgement per finding. Do not use blind-import to
change labels during the trial. Re-run the report with the same arguments.

Inspect matched and lost labels, root recall, grouped and raw precision, clean
false positives, evidence gaps, input and elapsed time including repairs. A pilot
is exploratory. Holdout support requires a positive lower bound for the paired
recall difference and improved root recall. No command enables a feature by default.

[Documentation index](README.md)
