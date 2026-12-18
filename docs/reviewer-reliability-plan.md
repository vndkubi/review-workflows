# How to check a change to Reviewer mode

The first Appsmith runs exposed three problems. A malformed citation could
cost a whole packet. A job that ran out of retries could stop unrelated
work. The dashboard could show a queued rebuttal while the first review
pass was still running.

Use the steps below to check those fixes. The [results](reviewer-results.md)
cover two manually selected PRs. For instructions on starting a session or
recording a decision, see the [Reviewer guide](reviewer-implementation.md).

## Reproduce the failure offline

Work from copies or read the original session directories in place. Leave
the run files unchanged. The first pair of runs included 13 drafts and one
response with no draft. Keep that response in the accounting.

```powershell
node scripts/reviewer-replay.js "<session-a>" "<session-b>"
node scripts/reviewer-compare.js "<baseline>" "<candidate>"
```

The replay script checks the raw response hash against the receipt and
hashes the draft it reads. An old draft may already contain repairs. Its
current hash can't establish what the draft looked like before those repairs.

Count every response when diagnosing retries. For first-pass acceptance,
take only the first response for each primary job. Record a timeout with
no response separately. Exclude votes, repairs, rebuttals and synthesis
from that denominator. Check their results separately.

Compare accepted packet hashes before and after the change. For a first
pass that used to require a repair, also compare the findings against the
eventual accepted version. The comparison script checks the pinned sources
for each run and lists earlier findings that didn't recur. Exit code 2 means
`HOLD`. A shared line number can help a reader locate a finding, but the
two claims may differ even if they have the same ID.

## Check the repair boundaries

A packet is one job's structured response. Run the full validator after
each repair. Check that the finding, evidence roles, quoted text and source
locations still support the same claim. A sentence explaining a check
mustn't be mistaken for a reference ID.

| Failure | Permitted recovery | When to leave the error in place |
|---|---|---|
| Missing `items` on an initial technical finding | Fill `[]` and record the field path when the frozen context has no grading inputs or assigned items. | Requirements exist, the supplied value is invalid or a reference is outside the job. |
| Repeated directory in a verification path | Copy the path from a single primary citation in the same finding. Check the line range, quote and frozen text byte for byte. | The source is ambiguous, the revision or repository differs, or the path has another kind of error. |
| Citation contains only a closing delimiter | Extend it by up to two verbatim lines from the immediately preceding trigger citation in the same finding, file and role. | The original excerpt, index or source metadata would change. |
| Two dispatch targets share one call site | Reuse the existing quote only when the file, line and symbol match and the declared type identifies one AST edge. Both verdicts must already be compatible. | The mapping is ambiguous or a caller verdict is missing. A `program_id` correction requires a unique contract entry at that location. |
| Extra closing braces in JSON | With recovery enabled, remove one extra brace after a code citation at the end of a finding's evidence array, or two extra braces after identical citations in a finding and its verification. | The paired objects differ, keys repeat, the citations belong to different findings, or trailing damage would require a second recovery mode. |

The caller case came from C15 and C30 in Appsmith #42390. They pointed to
different dispatch targets. Sharing the quote still requires an individual
verdict for each target. In shadow mode, validate a separate copy and leave
the original repair path alone. A shadow result can't authorize approval or
establish how many calls a live run would save.

See the tests for [input repairs](../test/reviewer-input.test.js),
[caller evidence](../test/reviewer-caller-repair.test.js) and
[shadow isolation](../test/reviewer-shadow.test.js).

## Check what happens when a worker stops

Exhaust one job's two attempts while another job is ready. The second job
should still start if the session has time and calls left. Count preflight,
planning and transport retries in the ledger. Try a planner failure separately.
When the planner never produced a valid plan, there may be no independent
work to dispatch.

On the dashboard, queue a rebuttal while a first pass is active. The first
pass should still show as running. Check the stop reason and usage even if
validation never ran. A missing file check must appear as a gap and block
approval. Verify that the dashboard can reopen an interrupted session
without changing its evidence.

```powershell
node scripts/test.js test/reviewer-reliability.test.js test/reviewer-session.test.js test/web-reviewer.test.js test/web-progress.test.js
npm test
```

### Optional input budget

The [supervisor](../src/lib/reviewer-session.js) checks the budget before
dispatch. For a running call it uses the largest applicable estimate from
the prompt length, completed first passes and observed usage. Cached input
is already part of input. Final usage replaces the estimate.

For a fresh Codex thread, the [usage reader](../src/lib/reviewer-usage.js)
checks up to 128 KiB at the end of the worker's log. It samples during
dispatch checks, every ten seconds and when final usage is missing.
A resumed thread may include earlier calls, so its cumulative counter
is unsuitable. If a sample is unavailable, keep the estimate. With a
budget set, missing final input usage blocks further calls.

Run this check with several workers. An input threshold stops new work
and lets active calls finish. The first parallel calls can exceed it.
If every initial slot would go to a topic search, the budgeted run
reserves one slot for file review. Check that the job list and each job's
obligations stay intact.

## Reproduce the Appsmith comparison

Start only the PRs the reviewer has selected, once each in a separate
data directory. Check the head, target, merge base, manifest, planned units
and required checks against the baseline. Keep `gpt-6-luna` at max effort,
diff-only scope, four workers, 32 calls and 30 minutes per PR. A runtime
change requires a fresh context. Never transfer decisions between runs.

The early trials used soft input thresholds of 21,563,487 for #21720 and
4,869,229 for #42390. The final pair used **no input threshold**. The call
and time limits still applied. These settings describe the experiments
in order, so an earlier budget stop can be distinguished from the final
deadline.

| Trial | Change from the preceding setup |
|---|---|
| First replay and UI pair | Enable `ARW_EVIDENCE_REPAIR=targeted`, `ARW_CONTEXT_COMPACTION=compact` and `ARW_EVIDENCE_CONTRACT_CLARITY=2a0` in an isolated dashboard. Keep the existing MCP settings. |
| Follow-up pair after C30 | Check caller recovery and exact round trips of saved MCP output, then enable `ARW_MCP_COMPACTION=both`. Keep the soft input thresholds. |
| Single follow-up on #42390 | Enable `ARW_JSON_RECOVERY=on`. Use replay only for #21720 in this round. |
| Final pair | Keep all five options enabled. Leave the input budget blank and use Vietnamese for both reports. |

In the single follow-up on #42390, preflight, T1 and V0 used 4,852,985
input tokens. The other five primary jobs used 1,203,166. The total was
already 1,186,922 above the threshold before voting or rebuttal. T1 and V0
both included the same 149 Java edges.

To measure that repetition, replay each prompt once. In compact mode,
[context-compaction.js](../src/lib/context-compaction.js) groups consecutive
edges by source, kind and confidence. Local indices refer to ordered target
lists, including repeated targets. Keep the original representation unless
expansion restores every byte and the shorter prompt saves space after
instructions. [Integration tests](../test/arw-v2-grounder-graph-mcp.test.js)
cover unchanged surrounding text and the default and non-Reviewer paths.
Report bytes separately from measured model usage. A smaller prompt may
still cause the model to overlook an indexed target.

## Decide whether the change is ready

Compare the ledger with the receipts and logs. Record wall time and call
counts by job type. Check usage completeness before comparing input,
uncached input or output. Inspect the report on desktop and at 390 px.
Check the console and confirm that only a human can record a decision.

Review each missing finding against the pinned source, including evidence
that contradicts it. Keep the pilot opt-in if a required check is missing,
a finding disappears without explanation or the evidence changes meaning.
The earlier cost experiments also tracked increases in token use. Token
counts were diagnostic only for the final pair.

### Independent quality test

Run `node scripts/reviewer-pilot.js` to inventory local `evals/cases`.
Pass a JSON file to the same command to evaluate independently scored
pairs. The [script](../scripts/reviewer-pilot.js) runs offline. Use an array
with one object per case.

| Fields | What to supply |
|---|---|
| `id`, `repo`, `mode` | A case ID, repository and either `diff-only` or `approved-spec`. |
| `defects`, `critical` | Unique reference defect IDs and the subset considered critical. |
| `independent`, `heldOut`, `labelsComplete` | Whether labels are independent, held out and complete. |
| `baseline.input` and `reviewer.input` | Identical `head`, `target`, `base`, `manifest`, `model`, `effort`, `policy` and `budget`. Include `spec` only for approved-spec cases. |
| Each arm's results | `matched` IDs, `falsePositives`, `unknown`, `understood`, `falseApproval`, `seconds`, `tokens` and `cost`. Leave unknown costs unknown. |

For each mode, use at least two repositories, two clean cases and four
cases with defects. Keep reference labels away from the operator and
randomize report order. Time how long a reader takes to identify the
session, blockers and unchecked work. Compare missed defects and false
positives, including any new critical miss. A passing data check still
leaves the release decision to a human.

[Documentation index](README.md)
