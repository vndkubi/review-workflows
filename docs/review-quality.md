# Audit review quality offline

Use this guide to investigate archived evaluations. For a single PR and
its feedback, see [Review analysis](review-analysis.md).

The audit preserves source runs, labels and settings. It writes new reports
and some commands also export private samples. It does not start an executor.
Use [diagnostics](eval-diagnostics.md) to inspect one scorecard in place.

| Need | Start with | What to verify |
| --- | --- | --- |
| Check eligibility | `audit --corpus main` | Read `manifest.json` and `corpus-audit.json` before interpreting scores. |
| Trace unmatched labels | `misses --runs RUN_ID` | Separate missing execution from a defect that was not reported. |
| Inspect stage costs | `yield --runs RUN_ID` | Count retries and incomplete usage. |
| Review the full evidence | `all --corpus main --json` | Protect the output and the separate blind export. |

Run from an ARW checkout with trusted local Git clones. Each selected
corpus needs both `cases/` and `runs/`. The script reads `evals/` for
`main` and `evals/java-study/` for `java`, independently of the CLI's
`ARW_EVAL_DIR`. Set `ARW_EVAL_REPO_MAP` if the clones moved. Git reads use
the recorded SHAs with lazy fetch disabled. Choose one command at a time.

```powershell
node scripts/review-quality.js audit --corpus main
node scripts/review-quality.js roots --corpus java
node scripts/review-quality.js evidence --corpus main
node scripts/review-quality.js yield --runs RUN_ID
node scripts/review-quality.js simulate --corpus main
node scripts/review-quality.js all --json
node scripts/test.js test/review-quality.test.js
```

Replace `RUN_ID` with an existing run ID. Use comma-separated IDs for
`--runs`. The default output is a fresh directory under `evals/review-quality`.
An explicit `--out` must name a new directory there or outside the checkout.
Missing requested runs, unreadable scorecards and checked baseline mismatches
can return exit 1. If only one corpus is present, select it with `--corpus`.
Read `manifest.json` for missing inputs even when the command produced files.
An excluded repeat appears in the inventory.

## Read the report in order

| File | Question to answer |
| --- | --- |
| `final-report.md` and `summary.json` | Which repeats qualified, which were excluded, and how many findings have labels? |
| `corpus-audit.json` and `regressions.md` | Do revisions, hashes and budgets match? Older packets may lack a recorded hash. |
| `root-cause-candidates.json` | Are several labels symptoms of the same problem? Read the original `root_cause_id` separately from inferred groups. |
| `stage-yield.json` | Which stage alone found a label or confirmed root? Stages can depend on each other. |
| `comparison.json` | Do case, repeat, SHA, diff, labels, tool, executor, model, effort and workload match? |
| `simulations.json` | How much historical cost could a proposed change affect? Net savings require a new measurement. |

Check the manifest against the artifacts. Count repeats individually.
Keep the Java corpus separate. Excluded labels stay in the inventory and
out of the scoring denominator. Zero mapped roots means there is no
mapping. A shared file, fix commit or overlapping line suggests a match
worth investigating. It cannot establish that two causes are identical.

## Investigate a miss

```bash
node scripts/review-quality.js misses --json
node scripts/review-quality.js quality --json
```

Read `miss-analysis.md` and `miss-analysis.json` for unmatched labels on
eligible runs. Keep incomplete runs under execution gaps. Start at
`UNKNOWN` and follow the assignment, cross-unit evidence, candidate,
rebuttal and final grouping in `finding-lifecycle.json`. A path in a prompt
or a line returned by a tool does not establish that the reviewer
understood the behavior. Missing logs cannot establish a context failure.

`quality-baseline.md` separates workloads and configurations.
`complexity.json` counts hunks, files, callers, edges, seams, interactions
and semantic fact bytes. The large-hunk group starts at the 75th percentile
of distinct cases per corpus and workload. Fewer than four cases or missing
data yields `UNKNOWN`. Compare elapsed time with the union of active call
intervals. Summed worker durations count concurrent calls more than once.

## Adjudicate without seeing the configuration

`evidence-audit.json` stores references and fingerprints. Verify revision
and line range exactly. Unsupported evidence and unavailable source remain
unverified. A correct quote can still support an incorrect conclusion.

The `evidence`, `quality`, `report` and `all` commands export private material to
a temporary directory outside the checkout. Use the printed `blind` path. Give the reviewer `blind.json` and
`labels.json`. Keep `key.json` and `batches.json` separate. The blind file
can contain source code. Do not commit these files.

The sample includes up to 30 random ungraded visible findings per corpus
and up to 30 additional priority findings, starting with P1 then P2 and
rotating among cases. Hidden findings include withdrawals. Controls may
overlap other groups. Never add the groups together to estimate precision.

Leave undecided entries empty. For example, a reviewer could record

```json
{
  "B1": {"decision":"tp","reason":"Verified against the pinned source","root":"R1","labels":["E1"]},
  "B2": {"decision":"fp","reason":"An upstream guard prevents the trigger"}
}
```

Run `node scripts/review-quality.js quality --adjudications FOLDER` with
the same runs and the directory holding the key and labels. Each ID can
have one decision. Check the hash, fingerprint and evidence. Only a true
positive may specify a root and associated labels. The audit leaves the
case and source runs unchanged. The precision range assigns all undecided
findings first to false and then to true. These bounds measure sensitivity
to missing labels. They do not describe sampling uncertainty. Report the
number of independent cases, graded findings and unresolved findings.

## Interpret simulations

- Reject S1 if a unique label or V0 scope disappears. S2 retains P0
  when the safety signal is missing. Compare modeled V0 jobs with actual
  jobs and document any assumed 25-file threshold.
- S3 counts duplicate citations in different rebuttal groups, excluding
  P1 and contradictory verdicts. S4 measures file and flow overlap.
  S5 counts repeated MCP lines in one attempt.
- The proposed cutoffs are 20% less input for S2, 25% less rebuttal
  input for S3, and both plus 25% less total input for S6. Preserve
  obligations, evidence and confirmed roots. Missing controls or usage
  leave the outcome inconclusive. Simulations change no live jobs.

## Run a separate live pilot

`ARW_QUALITY_MODE=standard` keeps the usual schedule. `shadow` records
hypothetical obligations. `deep` adds multi-agent jobs that may increase
cost. Refresh the context when changing modes, stages or runtime versions.

| `ARW_QUALITY_STAGE` | Extra work in deep mode |
| --- | --- |
| `flow` | Q1, Q2, Q6, Q7 and Q3 for known cross-unit connections, seams or flows |
| `verify` | Also Q4, Q5 and separate checks on eligible P1–P3 claims |
| `full` (default) | Also Q9 for up to two rounds of missing work, stopping on no progress |

Q10 reconciles findings with packets and limits aliases at every stage.
Q3 needs evidence on both sides. Q7 needs base and head for existing
files. Unanswered checks and budget stops remain gaps.

The [quality matrix](../config/baselines/matrix-quality.json) defines four
configurations. Agree on a model budget before starting. Hold revisions,
model, effort and corpus fixed. Separate Java, approved-SPEC, diff-only
and held-out cases. Include clean controls and at least three repeats.
The pilot targets all confirmed P1/P2 findings retained, at least 95%
independently judged precision and at most 5% duplicate causes. These
are study criteria. Report actual tokens, repairs, time and variation.

After the live pilot, inspect one saved matrix offline with
`node scripts/review-quality.js quality --runs ID_A,ID_B,ID_C,ID_D`. Open
`quality-gates.json`. Missing controls, repeats, independent labels or
real executor runs prevent a conclusion. Stop on a lost confirmed issue
or incorrect withdrawal. `REVIEW_HOLDOUT` requires an independent review.
`NOT_RUN` means no deep run was recorded.

[Documentation index](README.md)
