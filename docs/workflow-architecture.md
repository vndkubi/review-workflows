# Where each workflow runs

The [standard PR pipeline](architecture.md) compares revisions, plans checks
and produces a review report. To debug another workflow, identify what
started it and what evidence it can produce. The same dashboard can show
a local calculation, a queued job and a saved review side by side.

| Entry point | Execution path | First evidence to inspect |
| --- | --- | --- |
| [Offline diff](offline-checks.md) | CLI → Git snapshot → local checks | Output scope, check statuses and gaps |
| [Project stage](stage-check.md) | CLI → trusted rules → supplied JSON | Policy and artifact digests, unmet rules |
| [Whole repository](repository-review.md) | CLI or dashboard → tree inventory → optional model jobs | Commit, scope digest and file states |
| [Reviewer mode](reviewer-implementation.md) | Supervisor → PR pipeline → verified session | Attempt ID, ledger and result |
| [Business discovery](business-discovery.md) | Dashboard → discovery process → static analysis | Pinned commits, job log and saved report |
| [CI comparison](test-results.md) | Browser → selected files → comparison with saved criteria | Review ID, tested commit and test identities |

Paths below use the default [runs directory](../src/lib/runs.js). Keep
reports, logs and source excerpts private.

## Two checks that stop at the CLI

The [CLI dispatcher](../src/cli/arw.js) handles both checks before loading
`.env` or selecting an executor. Neither starts a PR review or writes a gate.

- **`check --offline`** calls `captureSnapshot` and `runOfflineCheck` in
  [offline-check.js](../src/lib/offline-check.js). A staged check reads
  the Git index and rejects an unmerged or changing index. A branch or
  range check uses the merge base. If the result looks empty, inspect
  `repo.changed_files` and `repo.effective_base` in the JSON output.
  A missing linter can leave a `PARTIAL` result with zero actionable leads.
- **`check-stage`** resolves a [project directory](../src/lib/project-policy.js)
  and loads `stages/<stage>.json`. The [stage evaluator](../src/lib/stage-check.js)
  checks the artifact against those rules. A `covers` rule requires a separate
  expected plan. A `revision` rule requires the expected Git ID from CI.
  Keep the policy and expectations outside the proposed change. `INVALID`
  means the check could not run correctly. `UNMET` identifies failed rules.
  `MET` covers only the supplied policy. Capture stdout in CI for the record.

## One committed tree

[Repository CLI dispatch](../src/cli/repository.js) bypasses PR orchestration.
[Source planning](../src/lib/repository-source.js) resolves one commit,
partitions eligible Git blobs and records exclusions and gaps. A CLI dry
run prints the plan without loading a provider. The [dashboard adapter](../src/web/repository-api.js)
uses a separate preview job. Its metadata lives in
`runs/repository-previews/<id>/preview.json`.

A live [repository review](../src/lib/repository-review.js) checks any
expected scope digest before dispatch. It shares `runModelJob` with the
[driver](../src/lib/driver.js) and uses `validateRepositoryPacket` from
[validate.js](../src/lib/validate.js). A unit with findings requires a
separate assessment. The [report builder](../src/lib/repository-report.js)
counts coverage against the original tree. Inspect `manifest.json` and
`report.json` under `runs/repositories/<id>/`. A scope mismatch calls for
a new preview. A continuation revalidates accepted work and receipts.
The [store](../src/lib/repository-store.js) refuses invalidated reports.

## One manually selected PR

The [Reviewer supervisor](../src/lib/reviewer-session.js) acquires ownership
of the PR and creates `runs/prs/<id>/reviewer/attempts/<attempt>/`.
Its worker checks [snapshot authority](../src/lib/reviewer-snapshot.js),
prepares a detached checkout and passes the pinned inputs to
[`reviewPr`](../src/lib/pr-review.js) with PR intent inference disabled.
The supervisor applies session limits around provider calls.

A worker returning a report is only one step. [Receipt verification](../src/lib/reviewer-proof.js)
checks the artifacts and coverage, writes `result.json` and binds it to
`reviewer/current.json` under the PR directory. For an interrupted job,
compare the pointer with the attempt, `snapshot.json` and `ledger.json`.
A newer attempt can supersede an earlier one. [Continuation](../src/lib/reviewer-continuation.js)
requires compatible verified progress and a current snapshot. A human
[REVIEW decision](reviewer-implementation.md#record-a-decision) rechecks
freshness and stays local.

## Discovery jobs and saved reports

[POST /api/discovery](../src/web/server.js) resolves local refs before the
[job queue](../src/web/jobs.js) starts [discovery.js](../src/web/discovery.js)
directly. Java scope inspection reads one server tree through
[source-scope.js](../src/web/source-scope.js). Flow tracing needs two
distinct repositories and uses the [route inventory](../src/web/route-inventory.js).
Neither path starts model jobs. Restricted mode blocks discovery.

The queue reads back `runs/.jobs/<job-id>.flows.json` before recording the
report digest. Later reads via `GET /api/jobs/<job-id>/flows` require a
successful job, matching arguments and unchanged bytes. For a 409, check
job completion, file availability and access mode. Preserve the original
report. Rerun discovery at the intended commits if needed. Static links
identify candidate paths. Verify persistence against a running test system.

## Test results stay in the browser

The [dashboard client](../src/web/public/app.js) reads selected Surefire
XML locally. `surefireRows` parses one suite. `combineSurefire` checks the
commit, review context and unique module and test identities across files.
`compareTestPlan` checks reported scenarios against the supplied plan.
These functions bypass the job queue and leave the saved review unchanged.

If CI reports a passing API test but omits the worker test, the API
result can match while the worker scenario remains missing. A skipped test
can count as reported. Check the original CI outcome separately. An
independent digest can confirm file identity, while execution provenance
depends on the trusted CI job.

[Documentation index](README.md) · [Reviewer handbook](reviewer-handbook.md)
