# Measure the cost of repeated context

This offline study compares two ways of shortening grep responses in
archived Java evaluations. It uses completed scorecards, frozen contexts,
receipts, tool events and packets. A fresh ARW clone has no private study
runs. To evaluate a new review, start with [Review analysis](review-analysis.md).

## Replay the archived runs

From the ARW root, run `node scripts/lean-benchmark.js` to measure bytes.
The default selection expects E3, E3plus and both H01v1 runs. Use `--root`
and `--runs ID_A,ID_B` to select local data.

For token estimates, the following PowerShell example installs an optional
tokenizer outside the repository. Installation needs network access unless
the package is cached. Replace the repository root with the directory
containing your trusted clones.

```powershell
$lab = Join-Path $env:TEMP 'arw-lean-tools'
npm install --prefix $lab --ignore-scripts --no-audit --no-fund js-tiktoken@1.0.21
$env:NODE_PATH = Join-Path $lab 'node_modules'
node scripts/lean-benchmark.js --tokens --repo-root ..\arw-real-repos
```

Each run creates a new directory with `manifest.json`, `profiles.json`,
`experiments.json` and `report.md` beside the study. Keep the outputs
private. The replay reads logs as data and leaves the original scorecards
and review settings unchanged.

## Interpret the measurements

1. Reconcile token and call totals with the scorecard. `cost.elapsed_ms`
   starts after planning. The union of call intervals counts concurrent
   work once. The rest of wall time includes setup, waits and writes.
   Shortening the longest call in a simulation holds other start times
   fixed. A real scheduler could behave differently.
2. Inspect unique matches by stage and root cause. A vote may depend on
   an earlier technical review. A repeated line requires the same revision,
   path, number and contents. `within` counts repeats in a job and `cross`
   counts the first reuse in a different job.
3. Compare `dictionary`, which replaces file names with indices, and
   `grouped`, which writes a name when the file changes. Both operate
   after existing grep limits. Keep the original text if parsing fails
   or size increases. Check the decoded text byte for byte.
4. Report `o200k_base` and `cl100k_base` separately. These estimates
   exclude prompts, envelopes, decoding instructions and cache effects.
   The `once`, `two_groups` and `retained` scenarios assume different
   reuse windows. They cannot reconstruct the model's internal turns.

The local study used 20 warmups and 100 seeded trials. With `--repo-root`
it replayed up to six grep requests per unique case three times each,
compared the text with the log and checked quotes. Candidate time adds
formatting to the original handler time. Even the first request can hit
a cache. Split large runs if retained response text exceeds memory.

## Decide whether to run a pilot

Group runs by tool and corpus hash. Require both encodings, at least
four repositories, matching Git output, verified quotes and reconciled
usage. Missing evidence makes the result inconclusive.

The study required at least 35% fewer grep tokens and 10% fewer MCP text
tokens per encoding, both overall and on at least 75% of repositories.
Formatting p95 had to stay within 2 ms. Total handler p95 could rise by
at most 5% on first and repeated requests. A measured miss gives
`NO_GO`. `OFFLINE_CANDIDATE` only qualifies the format for further tests.

For a separately budgeted pilot, compare the same SHA, model and effort.
Include clean controls and blind assessment. Track lost findings, required
checks, evidence, retries, usage and elapsed time. Two PRs can surface a
regression but cannot establish quality across repositories.

## Inspect T1 separately

With the same `NODE_PATH`, run `node scripts/t1-audit.js`. The optional
first argument is the study runs directory. It needs one scorecard for
each suffix `E3`, `E3plus`, `h01v1-target-A` and `h01v1-target-B`.
Read `audit.json` and `report.md`.

The audit includes continuations and repairs for `packets/technical/T1.json`.
It resets history per attempt and keeps unparsed responses. P1 simulates
retaining a unique changed span with five lines on each side in head reads
of at least 100 lines. Check citation positions afterwards. P2 replaces
previously seen lines with references within the same attempt. Its estimate
omits the cost of numbering and retrieval.

The proposed thresholds were 25% less MCP text and 15% less simulated
input. Local p95 used 10 warmups and 50 measurements of both transforms
per attempt with MCP activity. Neither threshold measures live savings.

[Documentation index](README.md)
