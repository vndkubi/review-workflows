# Investigate a stored evaluation

Start with the original scorecard. Use `audit` to check how labels matched
findings and `diagnose` to trace a missed label through saved artifacts.
Both commands run offline and leave labels and scores unchanged.

Run from the ARW checkout. Use `eval list` to find the run directory ID.
Replace `RUN_ID` and `CASE_ID` with saved IDs. The [evaluation guide](evaluation.md)
covers new runs, which can consume provider quota.

```sh
node src/cli/arw.js eval list
node src/cli/arw.js eval show RUN_ID
node src/cli/arw.js eval audit RUN_ID --json
node src/cli/arw.js eval diagnose RUN_ID
node src/cli/arw.js eval diagnose RUN_ID --case CASE_ID --json
```

| Symptom | First inspection |
| --- | --- |
| Recall looks unexpectedly high | [Check match overlap](#check-the-denominator) and count eligible labels. |
| A defect disappeared | [Trace a miss](#trace-a-miss) for the exact case and repeat. |
| Too many findings lack labels | [Export a blind sample](#calibrate-with-independent-reviewers) for separate assessment. |
| Several runs disagree | [Audit the corpus](review-quality.md) for differing inputs, costs and exclusions. |

If the archive is missing, check `ARW_EVAL_DIR` and the local
`runs/RUN_ID/scorecard.json` below that directory. Use `eval show` for
the saved Markdown scorecard. Keep both scorecard files and the linked
review artifacts together. A fresh clone does not contain those private runs.

## Check the denominator

An audit groups findings and labels by case and repeat. Official recall can
credit one finding against several labels. The diagnostic also computes a
maximum bipartite matching, where each finding and label can be used once.
Divide that count by the scored label count for a sensitivity check.

For example, if a single finding matches two of two labels, official recall
can be 2/2 while the one-to-one check yields 1/2. Read both labels before
concluding that two independent defects were found. Missing match details
can leave the diagnostic unknown. `NO_RESULT` cases are coverage gaps outside
the denominator. Near misses add no credit.

| Warning | What to check |
| --- | --- |
| MULTI_LABEL_HIT | Does the evidence support each label or only a shared location? |
| MULTI_FINDING_HIT | Do multiple reports describe the same defect? |
| SHARED_NEAR_MISS | Which label describes the actual failure? |
| APPROX_MATCH | Do the trigger, mechanism and impact match the prose label? |

Audit can use today's case definitions for nearby labels. Verify that the
meaning has stayed the same before linking anything. Finding IDs are local
to a repeat, so counting IDs across repeats can overstate distinct defects.

## Trace a miss

1. Follow the stored case's review pointer. Check the validation context ID
   and digest, then the plan's unit digest. This traces the archived artifacts
   without revalidating the entire checkout. Raw reviews lack the staged trace.
2. Compare recorded and current base and head. A mismatch suppresses path
   comparisons. When the pair matches, inspect reviewable files and explicit
   plan coverage. A file assignment cannot tell you whether a worker read it.
3. Inspect the original candidate and job errors. `REDTEAM_LOSS` means a
   withdrawn finding matched a missed label. `BUDGET_GAP` describes a job.
   Neither signal alone establishes the cause of a missed defect.
4. Keep attribution `UNKNOWN` when evidence is incomplete or competing stages
   could explain the miss. The reported run ID follows the archive directory,
   even if it has been renamed.

## Calibrate with independent reviewers

Export unlabelled findings to a fresh directory outside the checkout. Separate
the answer key from the reviewer. The export uses current labels, which may
differ from the historical scorecard.

```sh
node src/cli/arw.js eval blind RUN_A RUN_B --out ../blind-export
```

Use a new output path for each export. Keep `key.json` private. The
[corpus audit](review-quality.md#adjudicate-without-seeing-the-configuration) uses a different file format.
Read `items.json` against the pinned code and requirements. Enter `tp` or `fp`
in `labels.json` only with evidence. Leave unresolved entries blank. Audit
previously matched findings separately. Preserve the original scores and
labels before importing decisions or rescoring, since those operations change
local data.

[Evaluation guide](evaluation.md) · [Documentation index](README.md)
