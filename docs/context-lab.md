# Offline context experiments

Run `node scripts/context-lab.js A` from this checkout. Each phase writes
JSON and Markdown under `ARW_LAB_DIR` or the OS temporary directory in
`arw-context-lab`. Use a separate output directory for each comparison.
The baseline was recorded at `11d50fa`. Each candidate compares the same
inputs in process against the disabled path. The runner never calls a model.
Do not use a live runs directory for tests.

## Coverage and session counters

- `ARW_COVERAGE_EVIDENCE=off|shadow|enforce` defaults to off. Shadow computes
  evidence counts without changing completion. Enforce requires every owner
  of each split obligation to supply support. Missing locations remain
  unresolved. A reviewed row on another job cannot make up for a gap.
  The ledger consumes only packets that have passed ordinary validation.
  A citation overlapping a location demonstrates coverage of that location.
  It cannot prove runtime behavior.
- `ARW_CONTEXT_TELEMETRY=off|observe` defaults to off. Turn maximum,
  cumulative input and cached input are distinct. Peak is unknown unless
  an executor explicitly supplies occupancy samples. Samples are reduced
  to counts and a maximum. The built-in CLI does not report those samples.

Changing a registered experiment setting changes the execution manifest.
Refresh contexts before comparing configurations. Keep raw prompts, server
logs and review data out of commits. Never infer recall, precision or the
price of model calls from these offline trials.
