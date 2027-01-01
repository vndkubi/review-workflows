# Review one pull request locally

Use Reviewer mode when you want to read the evidence for a specific PR and
record a decision on your machine. You pick the PR and start each session.
ARW fetches the PR into separate Git refs and reviews it in a detached
worktree. Your working files and index stay in place. This mode never
posts findings to GitHub or starts a session when the author pushes a commit.

Already have a result? [Read the status](#read-the-report),
[check a finding](reviewer-handbook.md), [record a local decision](#record-a-decision)
or [recover a stopped session](#recover-an-interrupted-session).
For a pending GitHub review, use the [standard workflow](review.md#read-the-result-before-publishing).

## Start a session

You'll need a [mapped clone](setup.md#map-the-repository-before-your-first-pr)
with full history, a matching GitHub remote and a `gh` login that can read the
PR. The PR must be open and ready for review. Starting a session can send
source to the [configured provider](setup.md). Check the project's data
policy before starting, especially for [payment data](payment-data.md).

1. Open **New review** and select **Reviewer mode (pilot)**.
2. Enter the repository and PR number. Leave **Ticket** blank for a diff-only
   review. To check requirements as well, [link an approved SPEC](#link-a-spec-to-a-pr).
3. Check the limits and click **Start reviewer session**.

For a diff-only review from the ARW checkout, replace `owner/repo` and
`123` with one repository and one PR. Leave out `--ticket` for this mode.

```powershell
node src/cli/arw.js review --reviewer --repo owner/repo --pr 123 --minutes 30 --max-calls 32
```

Save the directory printed after `Reviewer session`. Each attempt has
its own directory. The final line gives the status, reason, outcome, call
count and path. Keep the session files private.

The defaults allow 32 model calls across the session and 30 minutes of wall
time. A standard job gets an initial attempt and one repair. Each provider
call counts towards the session limit, including transport retries.
Some [experimental profiles](reviewer-experiments.md) allow another
attempt on a chunk when the validator confirms progress.

The supervisor reserves the last 30 seconds to finish the session.
For sessions of at least three minutes, it stops dispatching new work
another 45 seconds earlier to leave time for verification.

Leave **Input token budget** blank to use just the call and time limits.
If you set it (`--input-budget` on the CLI), ARW estimates how much input
the next call will need. Calls already running can take the total over that
threshold. None of these settings guarantees a fixed price.

### Link a SPEC to a PR

On the SPEC screen, enter `owner/repo#123` in **Reviewer PR link** when
you approve the specification. A ticket at `LIGHTWEIGHT_READY` still needs
a full SPEC. If the ticket came from a PR, its recorded source must match too.

After reading the SPEC and deciding to approve it, you can record that
decision from an interactive terminal.

```powershell
node src/cli/arw.js gate approve --ticket TEAM-7 --gate SPEC --for-pr "owner/repo#123"
```

Choose that ticket in the dashboard or add `--ticket TEAM-7` to the review
command. Reviewer mode won't infer a ticket from the PR slug or silently
drop requirements if verification fails. For the existing ticket workflow,
leave Reviewer mode off.

## Read the report

Start with the revision and the coverage gaps. A worker can return several
findings about a change while the file checks are still pending. For example,
[Appsmith #21720](reviewer-results.md) had seven entries on screen when the
deadline expired. None of its 233 files had completed all the required checks.

| Session status | What you can conclude | CLI exit code |
|---|---|---|
| `completed` | ARW verified the required work. Read the findings before deciding. | 0 |
| `partial` | Some work is missing. Approval is disabled. You can reject a current, verified report locally. | 1 |
| `failed` or `cancelled` | Check the job log and the last recorded call. | 1 |
| `no_changes` | There was no diff to review. ARW made no model calls. | 2 |
| `blocked` | Check the mapped remote, full history, PR state and any linked SPEC. Read the error before starting again. | 3 |
| `interrupted` | A recorded interruption needs [recovery checks](#recover-an-interrupted-session). | 1 if returned by the command |

A CLI error can also return 2. An interrupted process may leave no exit
code. In that case, check the session receipt. Treat `zero_findings` as a
statement about the scope that ARW checked. An incomplete review can't
establish that a PR is clean.

For example, `completed` with `findings_present` means the required work
finished and at least one active finding remains. A `partial` result with
`undetermined` still needs investigation even if the screen lists no
findings. Read the stop reason before spending more calls.

## Investigate a finding

Open **Review analysis** from the report. Check the original validation
messages in **Gaps**. In **Feedback**, record the evidence for each label.
Use **Compare reviews** if you have another session on the same revision.
The [analysis guide](review-analysis.md) explains the labels and task costs.
These pages work on saved snapshots. Recheck the current PR before deciding.

## Record a decision

The CLI prints the session directory. Use that directory for both commands
below. Check `snapshot.json` for the PR revisions, `ledger.json` for calls
and `result.json` for the outcome. Read the corresponding revision's report.

```powershell
node src/cli/arw.js gate status --run "<session-dir>" --gate REVIEW
```

The status check can contact GitHub to verify the saved snapshot. Read
the printed status and **Review version** even if the command exits 0.
For `unknown` freshness, restore connectivity and check again. For a stale
PR, start a new review. A `superseded` attempt has a newer session.

Use an interactive terminal. Keep the **Review version** shown for the
report you read. If you decide to approve it, pass that version to the
write command. Use `reject` to reject the report. To defer the decision,
leave the gate untouched.

```powershell
node src/cli/arw.js gate approve --run "<session-dir>" --gate REVIEW --expected "<version-you-read>" --request-id "decision-001"
```

Every CLI write to REVIEW requires `--expected`, including older profiles.
If the version has changed, reopen the report. Fetching the latest version
just before writing would let a stale tab approve a report you haven't read.

The decision and the original review have separate request IDs.

- For a decision, choose 8 to 80 letters, digits, underscores or hyphens.
  If the reply gets lost, resend the same decision with the same ID.
  Choose a new ID for a different decision.
- For `review`, ARW generates 32 lowercase hexadecimal characters by default.
  Repeating the same ID and payload for the same PR returns the existing
  session's status. A rejected request needs investigation before a retry.

## What ARW checks

```mermaid
flowchart TD
  U[Dashboard or CLI] --> P[Claim the PR and check the requested scope]
  P --> S[Pin the PR revisions and list changed files]
  S --> W[Run the planner and review jobs]
  W --> V[Validate packets and check coverage]
  V --> R[Read the report back and record a receipt]
  R --> H[Reviewer reads the evidence]
  H --> D[Recheck GitHub and the report version under lock]
  D --> G[Save locally or ask the reviewer to reload]
```

ARW compares the PR head, the tip of the target branch and their single
merge base. It also checks the branch names and PR description. If the
target branch moves, an unchanged diff can still require a fresh review.
GitHub may change again after the last check. The local lock only serializes
writes on this machine.

| Layer | Responsibility | Cost or failure mode |
|---|---|---|
| Dashboard and CLI | Show one session and the version the reviewer read | A stale view requires a reload. |
| Node supervisor and workers | Enforce limits and check each job's evidence | Missing checks can leave a partial report. |
| Local files | Keep the snapshot, report and receipts under `runs/prs/<id>/reviewer/attempts/<attempt>/` | Separate attempts and worktrees take disk space. Verification reads and hashes the files again. |
| Git, `gh` and the executor | Check revisions, prepare a detached worktree and run the model | Network failures can leave the report read-only. ARW doesn't resume after a reboot. |

## Recover an interrupted session

If the worktree disappears or a job stops responding, inspect the job log,
session files, ledger and `owner.lock` before starting another review of
that PR. Match the process start time, nonce and attempt directory to the
running process tree. A PID can be reused.

Keep the lock while ownership is uncertain. Once you confirm the process
tree has stopped, save the evidence before manually resolving an orphaned
lock. Age alone is insufficient. Keep incomplete files for diagnosis.
An `unconfirmed` status means ARW could not verify the result while a
lock was present.

### Continue with a new budget

ARW never restarts a session automatically. For the current attempt with
a verified receipt and saved progress, look for **Continue with a new
budget**. Enter new call and time limits, check the input token budget
and choose **Start continuation**. The new limits apply to the new
attempt. Earlier calls remain recorded.

For the CLI, use the prior attempt's 32-character ID from the end of its
directory path. Repeat the original repository, PR, model settings and
any `--ticket`. Choose the new limits deliberately. This example allows
up to eight more calls and two minutes for a diff-only attempt.

```powershell
$prior = Read-Host 'Prior attempt ID'
node src/cli/arw.js review --reviewer --repo owner/repo --pr 123 --continue-from $prior --max-calls 8 --minutes 2
```

Only a compatible `partial`, `failed`, `cancelled` or `interrupted` attempt
can continue. ARW checks the current PR, frozen inputs and saved progress.
It can reuse verified checkpoints and independent packets in a new
attempt. Decisions do not carry over. Study profiles, related repositories
and stored context plans require a fresh attempt. If verification fails,
preserve the old evidence and investigate before starting a new session.
Changing profiles won't repair an old context after a runtime change.

See the [test plan](reviewer-reliability-plan.md) for replay commands and
the [verification results](reviewer-results.md) for the release decision.

[Documentation index](README.md)
