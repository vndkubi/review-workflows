# Repository benchmark tools

These offline scripts separate the working engine, frozen evidence and human
labels. They never dispatch a worker. Run them from the ARW root on a machine
allowed to read the original results. Keep all output in a private directory
outside the checkout under review. The examples use PowerShell and a new
directory inside ignored `evals/`.

## Capture and verify

Use the same local checkout, model settings, output language and ARW files
as the recorded runs. The strict historical capture requires a common plan,
a complete first dispatch for every unit, shared policy and matching executor.
It reads `ARW_RUNS_DIR`. It refuses a missing input or changed digest. It cannot
reconstruct an old runtime from Git HEAD when local edits were in use.

```powershell
$dir = "evals/repository-benchmark/$([guid]::NewGuid())"
$checkout = Read-Host 'Absolute path to the reviewed Git root'
$ids = (Read-Host 'Existing run IDs separated by spaces') -split ' +'
$locked = node scripts/repository-benchmark/snapshot.js capture "$dir/control" $checkout @ids | ConvertFrom-Json
$pin = $locked.seal
node scripts/repository-benchmark/snapshot.js verify "$dir/control" $pin
node scripts/repository-benchmark/snapshot.js reproduce "$dir/control" $pin $checkout
```

Record the returned seal separately before modifying the workspace. Verify
using that trusted value. A digest supplied by the same untrusted source as
the files provides no authenticity guarantee. A snapshot contains source,
prompts and private drafts. Do not commit, publish or send the folder to a model.
The engine copy contains only the ARW runtime, CLI, shared policy, schemas,
package manifest and capture tool. To freeze the current engine alone before a
later experiment, use `node scripts/repository-benchmark/snapshot.js engine <new-directory>`.

## Replay with no provider

```powershell
node scripts/repository-benchmark/replay.js "$dir/control" $pin "$dir/trace.json"
node scripts/repository-benchmark/compare.js "$dir/control" $pin "$dir/counterfactual.json"
```

Replay checks prompt content against the assigned primary ranges and same-run
history, then reproduces each recorded decision and the claim counts inherited
by repairs. It supports the literal, quote and line ID contracts. Use
`compare.js` on literal controls only. It compares per-attempt quote relocation,
the first valid review per unit and a retrospective that preserves all later
claims. It also exercises line ID encoding on known text. A round trip
cannot predict how often a model will select a correct, relevant line.

## Keep grading separate

`lock-labels.js <control> <seal> <private-grades> <new-output>` expects a
prepared historical comparison. The private grades directory contains
`start.json` with `sha` and `oracleSha256`, an `oracle.json` with versioned
primary and supplementary cases, `controls.json` with per-release results,
and `final-comparison.json` with a group catalog and one entry per run.
Each run entry has `id`, `audit`, graded report `rows` and `provisional`
claims. Label a group by trigger, mechanism and observable effect. Preserve
unresolved claims as unknown. Do not infer recall from the number of valid
packets or score a discarded claim as a reported finding. The lock is local
to the scorer and never becomes a worker input.

Use distinct case IDs across the primary and supplementary lists. Each list
contains tuples beginning with the case ID. The oracle's `tag` selects the
affected release in `controls.releases`. Each primary case must fail its
expected behavior there (`results[id].meets === false`) and meet it on at
least one other release. All releases must include the same nonempty set of
negative controls (`N1`, `N2`, …), with `meets === true`. Store unconfirmed
cases separately from this verified benchmark. Only registered case IDs are
valid in a catalog entry's `oracle` and `partial` fields.

Run `node scripts/test.js test/repository-benchmark.test.js` for synthetic
checks of sealing, contamination, repairs, both experimental formats and
later-only claims.
