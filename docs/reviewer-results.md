# Reviewer mode on two Appsmith pull requests

On December 17, 2026, Reviewer mode finished all 16 file checks on
[Appsmith #42390](https://github.com/appsmithorg/appsmith/pull/42390).
On [#21720](https://github.com/appsmithorg/appsmith/pull/21720), the dashboard
showed seven findings when time ran out. None of the 233 files had completed
all the required checks. The dashboard kept **Approve** disabled.

Reviewer mode remains opt-in. The new runtime accepted more packets on
both PRs. Some earlier findings didn't recur, and neither final run reported
usage for every call. We can't tell from these runs whether the change
preserved defect detection or saved tokens.

[Run a local review](reviewer-implementation.md) or
[reproduce the checks](reviewer-reliability-plan.md).

## What changed on each PR

A primary packet is a validated response from a review job. Some jobs
look for a particular class of defect across the diff. Others have to
account for specific files. The dashboard counts a file as reviewed only
when the required evidence is present.

| PR and run | Accepted primary packets | Files reviewed | Calls with usage / total | Input tokens including cache | Run time |
|---|---:|---:|---:|---:|---:|
| #21720 baseline | 2/16 | 0/233 | 8/8 | 21,563,487 | 24m 28s |
| #21720 final | 10/16 | 0/233 | 11/15 | ≥26,304,472 | 28m 49s |
| #42390 baseline | 4/7 | 3/16 | 8/8 | 4,869,229 | 16m 30s |
| #42390 final | 7/7 | 16/16 | 13/14 | ≥4,427,345 | 19m 18s |

Run time excludes the queue. The final #42390 run waited another 28m 39s
to start. The two lower bounds include only reported input. The missing
calls could change the cost comparison for #42390.

### #21720 ran out of time

All ten topic searches returned valid packets. One finding lacked an
`items` field. The frozen context had no grading inputs, so the runtime
could supply an empty list and validate the packet again. Four file jobs
timed out and the remaining two never started. The session ended with
`DEADLINE` and `EXECUTED_FAIL` before synthesis.

Three earlier findings concerned mobile coordinates, preview styles and
horizontal resizing. None recurred. A source check raised a question about
the resize claim in particular. At the reviewed revision,
[the auto-height helper](https://github.com/appsmithorg/appsmith/blob/af9805edcaac481f53a93c362ae0f105514af0ab/app/client/src/widgets/WidgetUtils.ts#L733-L745)
returns false for flex children. That rules out the cited auto-height
branch for those widgets. A child of a fixed container within an Auto Layout
app needs a separate check. We didn't run Appsmith to reproduce these
behaviors, so the three missing findings remain unscored.

### #42390 finished with findings

T1 reused the C15 citation for C30 after the runtime verified that the two
dispatch targets shared a call site. The synthesis worker produced no output
for 180 seconds. It resumed and finished. All required checks passed
(`EXECUTED_PASS`). The report retained a MySQL P3 after rebuttal and a
Snowflake P4. Earlier trials also raised Databricks and PostgreSQL concerns
that didn't recur in this run.

We checked 16 views for each PR in Chrome, including the layout at 390 px.
We left the decisions to the reviewer and posted no comments.

## How we compared the runs

The runtime baseline was `9af4769` on main. The test host ran Windows,
Node v22.23.4 and Git 2.54.0.windows.1.

**Offline replay.** We replayed first responses from seven saved sessions
through the driver and validator. Each response had to match its recorded
hash. Two of 43 primary calls timed out without a response. Of the remaining
41, the previous replay accepted 36 and the final replay accepted 39.
Two still lacked evidence. All 31 packets that had passed on the first
attempt retained their SHA-256 hashes. No result moved between sessions.

**Dashboard runs.** Chrome sent one start request per PR in the final pair.
For each PR we matched the head, target, merge base, manifest, units and
required checks to the baseline. Both reviews used `gpt-6-luna` at max
effort, Vietnamese reports, a diff-only scope and four workers. Each had
32 calls and 30 minutes available, with no input threshold.

We enabled `ARW_JSON_RECOVERY=on`, `ARW_CONTEXT_COMPACTION=compact`,
`ARW_EVIDENCE_REPAIR=targeted`, `ARW_EVIDENCE_CONTRACT_CLARITY=2a0` and
`ARW_MCP_COMPACTION=both` together. These runs can't isolate the effect
of any one setting.

A separate #42390 run used English and the earlier soft input threshold.
It lacked complete usage and synthesis, with one obligation still open.
We excluded it from the final pair. The queued #21720 request under the
old threshold was cancelled before it started.

The [comparison script](../scripts/reviewer-compare.js) returned `HOLD`
for both pairs. It flags `INCOMPLETE_SESSION` if either run is incomplete.
For #42390 that flag refers to the baseline. The final run finished, but
one call lacked usage data. The script runs after the review and can't
stop a session or approve a report.

## Can a stale tab record a decision?

A reviewer opened report A. Before the reviewer clicked Approve, the
current report changed to B. The old code could write the decision against
B. ARW now checks the version the reviewer read under the write lock. The
version includes any decision already saved, so a second tab can't silently
replace the first tab's decision.

We loaded the earlier [gate code](../src/lib/runs.js) and
[summary code](../src/lib/reviewer-summary.js) from `9af4769` and ran the
same helpers against both versions. Each trial used a fresh temporary
directory with two simulated revisions, a validation hash and
`EXECUTED_PASS`. We checked the return value and the gate file on disk.

| Expected behavior | Baseline | Updated |
|---|---:|---:|
| Read A and approve A while it is current | 20/20 | 20/20 |
| Block approval after A changes to B | 0/20 | 20/20 |
| Block rejection after A changes to B | 0/20 | 20/20 |
| Keep the first of two conflicting decisions on one version | 0/20 | 20/20 |
| Reject a changed report even if its pointer stays the same | 0/20 | 20/20 |
| Refuse a write without the version the reviewer read | 0/20 | 20/20 |
| Return the saved result after a lost reply without rewriting the file | 0/20 | 20/20 |
| Reject a reused request ID with a different payload | 0/20 | 20/20 |
| Total | 20/160 | 160/160 |

These are eight fixed event sequences, each repeated 20 times. They tell
us which writes the runtime allowed. They don't estimate how often a stale
decision occurs in practice. Both A-to-B cases initially failed and now
have [regression tests](../test/gate-invalid.test.js). A separate check of
`matchesRevision` with the same head but different known bases changed
from true to false.

## What the offline fixtures cover

The end-to-end tests used a temporary Git repository, `acme/shop#7`,
[a local stand-in for gh](../test/fixtures/reviewer-github.js) and a
[scripted executor](../test/fixtures/reviewer-executor.js). They made no
live model calls or GitHub writes.

| Test | Observation |
|---|---|
| One changed file with complete evidence | Chrome showed `completed` and `zero_findings` after four scripted calls. Coverage was 1/1 with no skipped files. |
| Empty diff | `no_changes` and zero calls. |
| Missing check verdict | `partial` and `undetermined`. The current verified report allowed local rejection only. |
| Planner omitted every SPEC requirement | Two rejected plans, `NO_PROGRESS` and no frozen context. |
| Approved SPEC with one call available | Four units, the snapshot, review items and SPEC were frozen. The run then stopped at `BUDGET_EXHAUSTED`. |
| Several jobs competing for one call | The ledger recorded one call before `BUDGET_EXHAUSTED`. |
| Stalled executor with a one-minute deadline | One reservation, `DEADLINE` after 30.79 seconds and a released lock. The supervisor reserved the last 30 seconds for shutdown. |
| Duplicate Start with the same ID and payload | Two submissions created one queued job. The API refused a batch and a changed payload. |
| Conflicting decisions in two Chrome tabs | The first approval persisted. The stale rejection returned HTTP 409. Reloading showed the approval and zero verification issues. |
| Historical context `f6f53d7` | The copied report showed `EXECUTED_PASS` and four findings, each with a quote. We didn't rescore them. |
| Narrow screen | A 390 px viewport had a 390 px scroll width. The main tab had no console or request errors. The second tab's 409 was intentional. |

### Implementation and test coverage

The acceptance test IDs below refer to the original MVP-B plan. They
identify groups of cases. AT33 and AT34 were outside this release.

| Work item | Implementation and evidence |
|---|---|
| 001-002, AT01-03 | The gate tests above cover version checks, locking and retries. CLI writes also require `--expected` for older profiles. |
| 003, AT04-09 | The [snapshot](../src/lib/reviewer-snapshot.js) checks GitHub against Git. A moved target, draft PR, two merge bases and shallow history each stopped before the executor ran. |
| 004, AT10-13 | [SPEC tests](../test/web.test.js) cover a matching PR, a different owner and a modified `spec.md`. Luna's handling of a full SPEC remains unmeasured. |
| 005, AT14-16 | [Session tests](../test/reviewer-session.test.js) cover file accounting and synthesis. The manifest records deletions, binaries and renames before filtering. |
| 006, AT20-21 and AT24-25 | The [PR lock](../src/lib/review-owner.js) blocked a second process. Per-attempt refs and detached worktrees preserved the developer's index and unstaged changes. |
| 007, AT17-19 | The [supervisor](../src/lib/reviewer-session.js) records each reservation before launch and allows at most two calls per job. |
| 008, AT22-27 and AT30-32 | [Evidence checks](../src/lib/reviewer-proof.js) and [API tests](../test/web-reviewer.test.js) cover missing receipts, changed reports and connectivity failures. History without hashes stays read-only. |
| 009, AT26-29 | [Scoring tests](../test/reviewer-pilot.test.js) use synthetic pairs and score diff-only and approved-spec cases separately. |

Before the live runs, the focused gate and dashboard suite passed 20 tests.
The full suite at that point passed 1,679 of 1,680 in 503.51 seconds,
with one Ruff skip. All 29 changed JavaScript files passed `node --check`.
The CLI help listed both `review --reviewer` and `gate ... --expected`.

An early dashboard build read a packet three times when opening history
without hashes. Skipping version calculation for read-only history brought
that down to one read in the [performance test](../test/web-perf.test.js).
The pre-push suite for `ff6a644` later passed 1,720 tests in 423.65 seconds,
with one Ruff skip and no failures.

## What would justify enabling Reviewer mode by default?

The [offline inventory](../scripts/reviewer-pilot.js) found 50 cases from
five repositories, including 15 marked clean. None had a top-level ticket
or SPEC or a root cause ID in `expected`. Those counts alone can't classify
the remaining cases as diff-only. The independent paired quality test
(G5) remains `NOT_RUN`. See the [scoring protocol](reviewer-reliability-plan.md#independent-quality-test).

We haven't measured reader time, monetary cost, disk or memory use, or
p95 and p99 latency. Recovery tests don't cover power loss, reboot, PID
reuse or disk and rename failures at every write. A GitHub update can still
race the last local check. If verification fails, keep the report read-only
and inspect the job log. Runtime changes in `ff6a644` require a fresh
context to continue with that version. Keep the original evidence intact.

[Documentation index](README.md)
