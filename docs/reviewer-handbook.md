# Reviewer handbook

A review can finish and still ask for changes. It can also list zero findings
while leaving a caller unchecked. Start with the **revision and the gaps**.
Then decide whether the evidence supports each claim.

[Find the report](#find-the-report) · [Read the outcome](#read-the-outcome) ·
[Investigate a finding](#investigate-a-finding) · [Recover](#when-a-review-stops) ·
[Make a decision](#make-a-decision)

## Find the report

| What you ran | First place to look | What to match |
| --- | --- | --- |
| [Offline diff](offline-checks.md) | Terminal output or `agent-json` | Mode, changed files and base |
| [Local or standard PR review](review.md) | The printed `report.md` path under `runs/prs/` | Repository, base, head, report version and SPEC source |
| [Reviewer mode](reviewer-implementation.md) | The printed session directory, `result.json` and `report.md` when available | Attempt ID, PR head, target tip and merge base in `snapshot.json` |
| [Repository review](repository-review.md#read-the-result) | `runs/repositories/<review-id>/report.md` and `report.json` | Commit, exclusions, withheld files and eligible ranges in the saved scope |

The table uses the default runs directory. A standard review can refresh
the latest report. To investigate a past result, match its context to the
[revision directory](architecture.md#run-layout). For a Reviewer session,
keep the attempt ID too. Check that the revision is still current before
acting on a saved comparison.

## Read the outcome

Ask four questions in order. The examples in this table use a standard review.

| Question | Example | Consequence |
| --- | --- | --- |
| Did required work finish? | `EXECUTED_PASS` | Read the findings and recommendation. A successful run may have found a blocking defect. |
| What remains unknown? | `cannot_determine` on a required caller | A response exists. Inspect the unresolved obligation in **Not verified**. |
| What did ARW recommend? | `changes_requested` | Inspect the open blocking finding and the rebuttal. Other checks can still have gaps. |
| What did the reviewer decide? | No REVIEW decision | No human decision is recorded. Neither execution nor feedback supplies one. |

The [scripted end-to-end test](../test/e2e.test.js) illustrates the distinction.
One finding covers a failed rule and its boundary. The review finishes with
`EXECUTED_PASS`, `complete: true` and `changes_requested`. The review work
succeeded and the code still needs attention.

For standard reviews, `no_blocking_findings` can coexist with lower-severity
findings. `needs_investigation` directs attention to uncertainty. If you see
**Investigation requested**, open the unit's question. These notes are
separate from counts, recommendations and decisions.

Reviewer mode has [its own statuses](reviewer-implementation.md#read-the-report).
For example, a `partial` attempt can contain valid findings while the outcome
remains `undetermined`. An empty list in a filtered view can also hide findings.
Use **Show all** and inspect [verification details](dashboard.md#read-a-finding).

### Why counts can mislead

Suppose 22 checks have 22 answers and two say `cannot_determine`.
All 22 received a response. Two questions still need evidence.
Open [Review analysis → Gaps](review-analysis.md#investigate-the-gaps) to
identify the affected files, requirements and original validation messages.
For [assigned security checks](dashboard.md#read-security-coverage),
`COMPLETE` allows a conclusive failure. Read the verdicts as well as the count.

## Investigate a finding

Consider a proposed fee waiver for totals **above 100**. The patch changes
`total > 100` to `total >= 100`. This example describes how to investigate
a claim. It contains no recorded test execution.

| Total | Before | After | Question |
| ---: | --- | --- | --- |
| 99 | Charge | Charge | Does the lower control still behave as expected? |
| 100 | Charge | Waive | Can this exact value reach a real charge? |
| 101 | Waive | Waive | Does the upper control still behave as expected? |

1. **Check the rule.** Find the exact wording under [Expected behavior](requirements.md#read-the-requirements-behind-a-pr-review).
   If the description only says “large orders”, ask the owner how to treat 100.
2. **Read the code first.** Open the citation at the saved head and compare it
   to the base. A verified quote proves that the text exists there.
3. **Try to disprove reachability.** Trace [the caller](flow-impact-explorer.md).
   A caller that rejects totals of 100 cannot demonstrate this failure. Check
   a second caller and the value after rounding.
4. **Check the consequence.** A quote preview and an actual charge can use
   different paths. State which one you checked. Separate [static evidence
   from recorded execution](behavioral-impact.md#what-the-labels-establish).
5. **Find the smallest missing check.** If the charge path remains unclear,
   request a test at 100 with 99 and 101 as controls. [Match CI results](test-results.md)
   to this exact revision before stating that a test passed.

A useful draft for the author could read as follows.

> The condition now includes 100. The ticket says “above 100”.
> Can a checkout total of exactly 100 reach this method after rounding?
> Please cover that case and verify whether the final charge includes the fee.

Use [Draft for author](dashboard.md#read-a-finding) to prepare a question.
Review private content before copying it. Copying text does not send a comment.

## When a review stops

Read the command and status together. For example, **exit code 3** has three
different meanings in these workflows.

| Command | Meaning of 3 | Next action |
| --- | --- | --- |
| `check --offline` | `PARTIAL` | Inspect coverage gaps. A missing linter can leave zero reported leads and an unchecked file. |
| `review --reviewer` | `blocked` | Read the session reason. Check the current PR, target and prerequisites before starting another attempt. |
| Standard `review --repo … --pr …` | `AWAITING_INTENT` | Read the derived SPEC named in the log, decide at the SPEC gate and rerun only after resolving the decision. |

For other stops, identify what changed before spending another call.

- **Standard review** · For `EXECUTED_FAIL`, inspect **Not verified**, then
  **Units** and job errors if present. Unresolved obligations can remain
  after all jobs return. For `INVALIDATED`, identify the changed input and
  obtain a fresh review of the intended revision. [Validation on disk](architecture.md#investigate-an-unexpected-report)
  cannot fill a missing check.
- **Reviewer session** · Preserve the receipt, ledger and lock while you
  [verify ownership and recovery options](reviewer-implementation.md#recover-an-interrupted-session).
  A partial result cannot be approved.
- **Repository review** · If a budget interrupted work, [check continuation
  eligibility](repository-review.md#start-and-continue). If a required contract
  is missing, locate the evidence first. Repeating a completed job cannot
  supply it.
- **Environment or evidence** · Treat `ENVIRONMENT_BLOCKED` and `INCONCLUSIVE`
  as unresolved. Inspect tool availability or the rejected evidence in the
  [repair history](evidence-repair.md) before deciding whether to retry.

## Make a decision

For a current, verified Reviewer session, [record the decision](reviewer-implementation.md#record-a-decision)
against the version you actually read. If the version changes, reopen the
report. Leave the gate untouched while material questions remain open.
A SPEC decision applies to expected behavior. A REVIEW decision applies
to the report. [Feedback](review-analysis.md#record-feedback) records a separate assessment.

Only a [standard PR workflow](review.md#read-the-result-before-publishing)
can create a pending GitHub review. Preview it locally and check which
findings will appear inline, in the summary or be omitted. Submission is
a separate human action on GitHub.

[Documentation](README.md) · [How evidence reaches the report](architecture.md)
