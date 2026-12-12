# Auditing a stored evaluation

Run these commands from the repository root with a saved evaluation ID.

```sh
node src/cli/arw.js eval audit <run> --json
node src/cli/arw.js eval diagnose <run>
node src/cli/arw.js eval diagnose <run> --case <case-id> --json
```

Both commands work offline and leave scorecards and labels unchanged.
Use the stored scorecard for historical comparisons. The near-miss descriptions in
audit can come from today's case definitions. Check that the label still means
the same thing before using a suggested link command.

## Reading calibration

Audit groups edges by case and repeat. A maximum bipartite matching between
expected labels and finding IDs gives each side at most one match. Dividing
its size by the scored label count gives a sensitivity check. The official
recall still allows one finding to cover several labels. Neither measure counts
independently verified root causes. Missing match details can make the diagnostic
recall unknown. NO_RESULT cases are gaps and do not enter its denominator.

| Warning | What to check |
| --- | --- |
| MULTI_LABEL_HIT | Does the evidence support each label or only a shared location? |
| MULTI_FINDING_HIT | Do multiple reports describe the same defect? |
| SHARED_NEAR_MISS | Which labels, if any, describe the candidate's actual failure? |
| APPROX_MATCH | Do the trigger, mechanism and impact agree with the prose label? |

Near candidates do not increase either recall. Counts of distinct findings
refer to IDs within each repeat, not deduplicated defects across runs.

## Tracing a miss

Diagnose reads stored labels, including approximate prose when available.
It follows the case's review pointer and checks the validation context ID and
digest against it. A plan match compares the unit digest with the stored
context. This offline trace does not revalidate the entire frozen checkout.
Raw runs have no staged review. Missing or inconsistent artifacts leave gaps.
The run ID in the report follows the directory, even for renamed archives.
When the frozen context and plan digests check out, diagnose compares the
current case's base and head with the recorded pair. A mismatch suppresses
path comparisons. A matching pair permits a comparison of current label paths
with reviewable files and explicit file coverage in the plan. It does not
establish that the worker read those files or that the labels never changed.

A REDTEAM_LOSS means that the scorer matched a withdrawn finding to a
missed label. Check the original evidence before treating that match as
a true positive. A nearby finding alone leaves attribution UNKNOWN.
BUDGET_GAP is a job signal. A job failure, a noncanonical finding or a
successful plan digest check cannot establish the cause of a specific miss.
Use the JSON trace to inspect the recorded job errors and the original files.

## Human calibration

Export to a fresh directory outside the repository. Keep the key separate
from the reviewer. The export uses current labels, so counts can differ
from historical scores.

```sh
node src/cli/arw.js eval blind <run-A> <run-B> --out <fresh-directory>
```

Review items.json against the pinned code and requirements. Mark labels.json
with tp or fp only when supported, leaving unresolved entries empty. Audit
existing matched findings separately since blind export covers unlabelled
findings only. Keep a copy of the original labels and scores before importing
human decisions or rescoring. Those operations modify local evaluation data.
