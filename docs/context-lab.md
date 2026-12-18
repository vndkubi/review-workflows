# Offline context experiments

All ten switches default to off or legacy. Each participates in the frozen execution manifest.
Refresh older contexts after a runtime update or a settings change. Keep automatic splitting
and delivery changes on isolated fixtures until a separately budgeted Luna comparison.

```text
Interface         Settings, executor usage and frozen input snapshots
                         |
Orchestration     Render request -> check size -> split -> validate packets
                         |
State             Ledger, forecast and shadow measurements per revision
                         |
Reliability       Frozen hashes, checked quotes, job budgets and explicit gaps
```

| Trial | Opt-in setting | Scope and fallback |
|---|---|---|
| I01 | `ARW_COVERAGE_EVIDENCE=shadow` or `enforce` | Count checked obligations separately. Only enforce makes unresolved rows block completion. |
| I02 | `ARW_SPLIT_PLANNER=delivery` | Use the selected Java delivery, then estimate the rendered request and native schema. Recheck admission at dispatch. |
| I03 | `ARW_SEAM_BATCHING=experimental` | Group up to three pairs. Require a separate coverage ID with evidence from both sides. Unverified interactions block completion. Oversized seams remain gaps. |
| I04 | `ARW_SEMANTIC_INDEX=lazy` | Build an in-process map for each used key. Check SHA on every lookup. Scan above 8 MiB. |
| I05 | `ARW_SEMANTIC_SELECTION=shadow` | Record group counts and digest in semantic-selection.json. Keep every fact in the existing delivery path. |
| I06 | `ARW_CONTEXT_TELEMETRY=observe` | Separate peak occupancy from explicit samples, max turn input and cumulative usage. Missing observations remain unknown. |
| I07 | `ARW_TOKEN_ESTIMATOR=calibrated` | Compare an optional local js-tiktoken encoding with the byte estimate. Admission still uses bytes. Unknown encodings fall back. |
| I08 | `ARW_BUDGET_FORECAST=observe` | Estimate outstanding required packet work in context-forecast.json. Calls shows the lower bound. Repairs, synthesis and tools can cost more. |
| I09 | `ARW_PROMPT_PREFIX=stable` | Put the variable run block after packet rules and role. Keep repair instructions last. |
| I10 | `ARW_SPLIT_REUSE=shadow` | Revalidate historical split candidates in memory. Check policy, assignments, neighbors, dependency refs and packet hashes. split-reuse.json records zero adopted packets. |

Use `ARW_CONTEXT_GUARD=enforce` with `ARW_CONTEXT_SPLIT=auto` for split trials.
Set an explicit input limit and run budget. The hybrid path also needs
`ARW_SEMANTIC_DELIVERY=hybrid` and working semantic retrieval. Reset the individual
switches and refresh to return to the original scheduling and prompts.

## Reproduce

Run in order and stop on a nonzero exit. Use a clean environment with Node 22 and Git.
The test executor runs locally. The synthetic trials write JSON and Markdown under
`os.tmpdir()/arw-context-lab` or `ARW_LAB_DIR`. Integration prints JSON on stdout.

```sh
npm test
node scripts/context-lab.js integrated
node scripts/context-integration.js all
node scripts/context-integration.js split
```

The paired small PR uses one Git base and head across six fresh processes. The forced
overflow case is separate. No ticket or approved SPEC workload is pooled with this PR.
Compare completion, gaps, job statuses and fixture finding IDs before looking at time.
The microbenchmark uses five warmups and 30 paired samples per lookup workload.
The input cap simulation covers Java sections only. The index benchmark includes digest
verification and excludes disk reads, MCP transport and provider latency.

## Results on Windows with Node 22.23.4

The baseline at `11d50fa` allowed a completed split review when all packets were
valid even if a child or seam was unverified. I01 enforce blocked both fixtures.
The supported case stayed complete and the missing-packet case stayed incomplete.
In a forced overflow using a scripted reviewer, 17 of 17 obligations had valid
packets, 4 had supporting evidence and 13 remained unresolved in shadow mode.
A checked location cannot establish runtime behavior.

| Java delivery for 12,000 write facts | Bytes | Estimated tokens | At a 1M input cap |
|---|---:|---:|---|
| Inline | 4,927,515 | 1,642,505 | Blocked |
| Compact | 3,035,144 | 1,011,715 | Blocked |
| Hybrid | 1,305,835 | 435,279 | Fits this section |

These three existing delivery formats use a UTF-8 bytes / 3 estimate rounded up.
The runtime still needs a retrievable frozen semantic snapshot and MCP for hybrid,
and checks the rest of the request separately. No matching local Luna tokenizer
was available. All seven calibration samples returned UNKNOWN.

| Hybrid cap | Legacy jobs | Delivery planner | Planner and batching |
|---|---:|---:|---:|
| 128K | 36 | 36 | 18 |
| 256K | 36 | 10 | 6 |
| 512K | 10 | 1 | 1 |

All semantic IDs were preserved. The independent 16-leaf stress fixture went
from 120 seam jobs to 40 with the same 152 obligation IDs. Pair count remains
quadratic. Each batched job needs more evidence and can need more repairs.
I05 kept all 12,000 writes critical. I10 identified three eligible jobs on a
synthetic digest-only replay, adopted zero, and rejected modified history.
The delayed budget refresh seen on the first UI pass now reports zero remaining
required packets immediately after the final batch. In the synthetic two-job
case, a one-call limit raised BUDGET_AT_RISK. Explicit samples of 30K and 65K
produced a 65K peak. With only 1M cumulative input the peak remained unknown.

## Paired integration

| Small diff-only PR, median of three runs per variant | Legacy | All switches |
|---|---:|---:|
| Wall time (ms) | 10,848 | 10,750 |
| Process CPU time (ms) | 1,485 | 1,640 |
| Peak RSS (KiB) | 74,500 | 69,948 |
| Calls | 3 | 3 |
| Total prompt bytes | 89,458 | 89,458 |
| Common T1 prefix across repeats, full 256-byte blocks | 2,560 | 17,408 |

All six scripted outcomes matched. The observed 0.9% wall time difference is
too small to establish a speedup with three pairs. CPU increased 10.4%.
An earlier intermediate trial had a 4.6% RSS increase. Treat memory as
workload-dependent. Prefix overlap on a repeated fixture gives no measurement
of provider cache hits. No production defaults changed. Luna quality, actual
billing, ticket and SPEC behavior, and production tail latency remain unmeasured.

## Repeated semantic lookups

| Synthetic facts | Queries | Scan p50 / p95 ms | Lazy index p50 / p95 ms |
|---|---|---:|---:|
| 12,000 | First lookup including build | 5.86 / 9.08 | 8.22 / 12.64 |
| 12,000 | 16 after warmup | 82.62 / 85.79 | 7.10 / 7.95 |
| 50,000 | First lookup including build | 28.63 / 33.56 | 52.27 / 72.58 |
| 50,000 | 16 after warmup | 357.92 / 405.96 | 29.22 / 37.51 |

Use the index only for repeated queries in one process. Retaining parsed rows
and key maps costs memory. A new process pays the build cost again.
Thirty samples do not support a meaningful p99 or service guarantee.

The [offline measurements](context-lab-results.json) combine the integrated
microbenchmark, the structural rerun with the 1M check and three paired reviews.
The runtime under test was `09bd766`. No stored prompts or reviewed code are included.
Keep these switches experimental until separately approved paired Luna runs
measure missed findings, false positives, retries and actual token usage.

[Documentation index](README.md)
