# Read and compare Reviewer sessions

Open **Quality → Review analysis**. Select a repository, PR and session
by its profile, commit and start time. You can open a partial review.
The page reads saved results and makes no model calls. For the decision
itself, follow the [reviewer handbook](reviewer-handbook.md).

| Question | Where to look |
| --- | --- |
| Why did the run stop? | [Overview](#start-with-overview) for the reason and [Gaps](#investigate-the-gaps) for evidence. |
| Does a finding hold up? | [Feedback](#record-feedback) for original quotes, counterexamples and local labels. |
| Where did the budget go? | [Quality & cost](#interpret-quality--cost) for tasks, repairs and missing usage. |
| Why did a finding disappear? | [Compare reviews](#compare-two-sessions) for comparable tasks and revisions. |

If the session is unavailable, check the selected runs directory and the
original job. A stopped process may have left no verified report. See
[recovery checks](reviewer-implementation.md#recover-an-interrupted-session)
before launching another attempt.

## Start with Overview

**Overview** lists tasks that did not pass and the evidence still needed.
Expand a task to read its diagnostics and related messages. A vote can
stop even when every file and caller has a response. A task with no
linked gap is still worth checking. Some tasks are optional, so use the
recorded validation and result reason to interpret a partial review.

Open **Source evidence** to inspect a quote and its pinned revision.
Expand **Original validation messages** for the full list. **Earlier
sessions on this head** opens individual comparisons. Labels stay with
the session where you recorded them.

The decision shown here belongs to the saved snapshot. A partial review
cannot be approved. Check freshness in the live review before deciding.
If every task passed but the session is partial, check **Result reason**
and the original session ledger. A stop recorded during verification
can still prevent completion.

## Investigate the gaps

A check can have an answer of `cannot_determine`. In that case the
response counts towards coverage, but the question remains open. For
example, a report with 22 responses to 22 checks and two gaps still
needs investigation.

Open **Gaps** and expand a group. Read the original validation messages
before acting on the suggested cause. Look at the quoted code and the
assigned callers. A caller assigned to a task may have no bearing on
the particular gap. For a long list, use **Gap type** to narrow the
groups. Expanding a saved quote reads local evidence. Opening its GitHub
link requires access to the repository at the cited commit.

| If you see | What to check |
| --- | --- |
| Missing evidence | Find a source line or test that settles the specific claim. |
| Invalid packet | Check the rejected fields and the pinned input used by the validator. |
| Task failure or environment blocked | Check the last attempt, the job log and tool availability before retrying. |
| External dependency | Check the version and contract of the component outside the checkout. |
| Stale snapshot | Compare the PR head, target and merge base again. |
| Human decision | Ask the owner which behavior was intended and record the source. |

Groups help you triage the messages. Only a new validation can change
what the report says about coverage.

## Record feedback

**Local precision** uses the labels saved for this session. Their source
is unverified. A score of 4/4 could come entirely from AI assessments.
Independent precision remains unknown without a separate evaluation.

In **Feedback**, expand a finding and read **Original evidence**.
Select a label, explain the trigger or counterexample and choose
**Save assessment**. Include a file and line range. If a tool helped
assess a finding, identify it in the note so another reviewer can
distinguish that assessment from independent verification. Wait for
**Saved locally** before leaving the form.

| Label | When to use it |
| --- | --- |
| Confirmed | The change introduces the reported problem under the stated conditions. |
| False positive | Evidence contradicts the claim, such as a guard that rules out the trigger. |
| Valid suggestion | The proposal would improve the change, but you found no current defect. |
| Duplicate | Another finding covers the same cause. Include its ID. |
| Pre-existing | The same behavior is present at the merge base. |
| Needs evidence | A missing dependency, caller or requirement prevents a decision. |

For example, suppose the report says a fee is waived at exactly 100.
If a caller rejects that amount before the changed comparison, cite its
guard and check for other callers. Mark the claim **False positive** only
when the evidence rules out the reported path. If the decisive caller
is unavailable, choose **Needs evidence**.

Use **Report a missed finding** for an issue absent from the report.
Give it a title and cite the trigger, location and impact. Use **Clear
assessment** to remove a saved label. If another tab saved changes,
reload and check its edits before trying again.

The dashboard stores these notes under `review-assessments/` in the
configured runs directory. They bind to the repo, PR, head, session,
report digest and individual finding. A new session starts with its own
feedback. Saving a label never updates rejection memory, records a
REVIEW decision or posts to GitHub. For a decision, return to the
[Reviewer report](reviewer-implementation.md#record-a-decision).

## Interpret Quality & cost

Precision counts confirmed findings divided by confirmed plus false
positives. Four confirmed findings and two valid suggestions display
100% on four binary labels. That figure says nothing about the two
suggestions, unreported misses or how the reviewer performs on other PRs.
Without binary labels the dashboard shows **Insufficient data**.
Use [independent evaluation](review-quality.md) to estimate recall.

In **Usage by task**, filter by the task label and expand the row. Check
**Missing usage** before comparing totals. An older archive may need a
fresh export to show individual tasks.

- **Total tokens** includes fresh input, cached input and output. Reasoning
  is part of output. Repair tokens are already in the total. A `≥` prefix
  means at least one call lacks complete usage.
- **Wall time** measures elapsed time. Adding worker durations counts
  parallel work more than once. Expand a task to see calls, repairs and
  the input and output split.
- **Critical path before synthesis** shows how long the last call ran
  alone. Earlier dependencies are unknown. Shortening that call may
  change which worker finishes last.
- **Time to decision** requires a valid REVIEW record in the captured
  session. Feedback timestamps cannot supply that information.

## Compare two sessions

Open **Compare reviews** and select two sessions of the same PR. Check
the head, merge base and patch first. If any differ, ARW leaves the
findings unpaired. Compare task scope and coverage even when the revisions
match.

| Result | Interpretation |
| --- | --- |
| Repeated or Changed | One likely match on each side. Changed means the severity, state or category differs. Check both quotes and the trigger. |
| New or Missing | Only one side reported the finding and the counterpart task completed. Check whether the issue was missed or withdrawn. |
| Coverage gap | The corresponding task did not complete successfully. |
| Uncertain | The match is ambiguous or there is no comparable task. |

A repeated claim can still be wrong. The dashboard suggests matches
using overlapping citations and claim text. For controlled experiments,
use the [study comparison](reviewer-experiments.md) as well.

## Compare sessions from different runs directories

Use a new file named `review-comparisons.json` at the root of the dashboard's
runs directory. Run the following from the ARW checkout in PowerShell.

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

Use a separate terminal for this example. The environment variable
also changes where the dashboard saves subsequent feedback. To include
newer evidence fields from an old archive, export the original attempts
again to a fresh directory. Exporting the attempts does not copy local
feedback.

[Documentation index](README.md)
