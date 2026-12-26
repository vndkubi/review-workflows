# PI-04 · What prevented an experiment from becoming a release?

2026-12-26 · OBSERVATION, high confidence in counts, moderate in causal interpretation. Local archive inventory at ARW da8bce5. No candidate executed, no inference. For the separate current-source check see [PI-05](evidence.md).

## Reconciliation

One unit is one numbered folder from L01 through L92. Inspect the final checkpoint and last nonempty ledger record per folder. This is a historical slice. L93–97 directories also exist. Do not append later outcomes to the requested denominator or interpret folder count as independent trials.

| Slice | KEEP | DISCARD | INCONCLUSIVE | Source scope |
| --- | --- | --- | --- | --- |
| L01–44 | 0 | 15 | 29 | Mixed controls, pilots, replays and stopped runs |
| L45–92 | 0 | 7 | 41 | Zero recorded model calls in all 48 |
| Total | 0 | 22 | 70 | 92/92 status matches against ledger tails |

46 later records use calls and two use modelCalls (L67, L71). 46 also say NOT_RUN, L52 and L53 lack that live field. No paired directory in the later 48. This supports zero *recorded* calls. An unlogged provider request is not independently ruled out. Ledger and checkpoint may share a writer. Seven early entries lack the base field. 85 report da8bce5 as base prefix. Bstar is null in 64 and absent in 28. None establishes an accepted baseline. Release is false in 68, NO in 21 and absent in three. No release claim follows from missing fields.

## Three cases with different denominators

- **L44**, Mindustry, one historical development repair, one cluster. Both paired arms replay an earlier answer then dispatch one gpt-6-luna repair. Recomputed receipt and event hashes agree with both checkpoints. B used 34,099 input + 1,700 output = 35,799 tokens and 35,422 ms. C used 33,789 + 317 = 34,106 tokens and 11,763 ms. The historical score records both valid, support ID retention 0/1 versus 1/1. The combined 69,905 tokens belong to those two calls. No independent adjudication, four-arm comparison, holdout or quality interval. Output length, service variation and chance compete with the proposed repair effect. INCONCLUSIVE.
- **L87**, four settings on the same ten changes. Summing pair rows gives L85 → historical C path pairs 13/40 → 40/40, valid anchors 12/36 → 36/36, offline paths 40/40 → 40/40. The report records 55 targeted tests passing. Different denominators reflect nine anchors per configuration. This is a mechanical result on synthetic paths, not forty independent PRs. INCONCLUSIVE.
- **L90**, two repositories, 16 tree objects and 12 blobs. L89 → historical C accepted trees 16 → 0, identical blob reads 12 → 12, recorded Git processes 34 → 34. This does not establish latency parity. The report records 40 targeted passes but a full run with 2,224 passes, seven failures and one skip. Mixed decoding and inherited diagnostics matter. L92 reports all seven cases recovered, another full-run failure and a 6/6 isolated rerun. Causality of that remaining failure is UNKNOWN. Both INCONCLUSIVE.

Historical B/C names here are literal artifact labels. Never rename the historical candidate to today's accepted control C.

## Why zero KEEP is not a product verdict

These categories overlap. No exclusive percentage allocation is defensible. Inspect the cited checkpoint fields or result.vi.md within the named loop before reopening.

| Failure class | Evidence and competing account | Change the next decision |
| --- | --- | --- |
| Product hypothesis | L49 grouped 123 vs baseline 122, L50 fallback 0/142, L52 fixed counter 3.97% below that study's 5%. Local mechanism or workload mismatch, no user demand test | Estimate maximum avoidable work before another variant. Retire that variant on that workload |
| Implementation | L53 reason records 12/57 test failures before dispatch. L64 preserved snapshots 4/4 yet index bytes only 2/4 | Require negative fixtures for dropped input, altered state and encoding |
| Benchmark design | L44 single development repair, L45 one historical repository. No estimate of human decision benefit | Separate discovery, untouched confirmation and UI study |
| Missing oracle | L87 checks Git paths but lacks human correctness labels. L44 mechanical matching | Use Git for object identity, independent domain labels for defects. Neither substitutes for the other |
| Missing budget | L39 result reports budget exhausted after validation rejection | Cost all attempts before scheduling. Zero usage on a later offline study does not prove quota exhaustion |
| Release infrastructure | L44 and L92 reports state INIT_REQUIRED. No selected checkpoint establishes B* | Resolve trusted controller, approved policy and baseline ownership before a release campaign. Historical status may have changed |
| Measurement uncertainty | L44 single timing pair, L92 isolated success after suite failure | Preserve both results and seek independent repetitions, raw failure state and environment |
| Orchestration | L10 next action separates W1 isolation from W3 treatment. L59 fixture aborted without requirements. L90–92 diagnostic text influenced repair routing | Trace the first diverging stage and validate downstream consumers before attributing model failure |

A short deterministic correction need not be sold as an improvement in model intelligence. Test the narrow invariant first. Product eligibility still follows the authorized policy. Reject further experiments whose best possible result cannot change a decision.

## Later evidence that changes the choice, excluded from 92

The following aggregate audit stays separate from the checkpoint count. L87 and L90 pair.json SHA-256 values also matched their checkpoint hashes. These are consistency checks, not independent attestations.

| Local locator | Observation | Consequence |
| --- | --- | --- |
| L93 inventory.json, m.all / m.repair / m.graphOnly | Historical aggregate of 4,264 receipts, 58 heads, 1,206,690,097 tokens including cached input. 1,049 repairs accounted for 84,041,032. Three graph-only repairs used 102,419. 580 attempts had an unknown preceding reason | Recomputed graph-only share 0.00849%. Saving 5% of the total solely through repairs would require removing about 71.8% of repair tokens with no added work. L44 is a preservation question |
| L94 rows.json, grouped by head and exactMcp > 0 | Re-summed 2,242 initial technical attempts on 58 heads, 914,909,820 tokens. 56 exact MCP repeats in 34 attempts. Those entire attempts used 47,917,237 tokens | Even removing those attempts entirely reaches only 3.97% of the broader L93 total. REFUTED for a direct 5% total saving from exact MCP repeat removal alone in that sample. Indirect effects unmeasured |
| L95 result.vi.md | One historical pilot reported 401,018 → 247,943 tokens and 60,221 → 62,026 ms, both arms missed historical labels | Fewer tokens did not establish faster review or preserved detection. Both missed, so candidate causation is unproved |
| L96 result.vi.md and L97 contract.json | L96 reported neither arm matched the four approximate labels, 20 manifests with 19 heads and six base discrepancies. L97 proposed a merge-base preflight. No final L97 checkpoint in this snapshot | Do not retry a generic boundary prompt. Verify independent case identity and an authoritative expected behavior first |
| L93 boundary.json | Synthetic 30-cluster equal-score example returned INCONCLUSIVE for precision, recall and completion intervals | Rehearse degenerate outcomes before a live comparison. This synthetic result is not product performance |

The L93 aggregate was read, not reconstructed from every raw receipt. L94 is a subset, not another sample to add. No inference about billing, general prevalence or current B* is justified.

## Read-only reconstruction

Run the following with Node 22 from the repository root only when the private archive is present. Missing data means unavailable, never zero. This intentionally handles the observed layout. It reads files as data, emits aggregates and does not execute archived scripts. The archive stays out of Git.

```js
const fs = require('node:fs'), path = require('node:path')
const root = n => '_study/loop' + String(n).padStart(2,'0') + '-da8bce5/'
const read = (n,f) => fs.readFileSync(root(n)+f,'utf8').replace(/^\uFEFF/,'')
const data = (n,f) => JSON.parse(read(n,f))
const counts = {}, zero = [], unmatched = []
for(let n=1;n<=92;n++){
  const c=data(n,'checkpoint.json')
  const last=JSON.parse(read(n,'ledger.jsonl').trim().split('\n').at(-1))
  if(c.status!==last.status) unmatched.push(n)
  const key=(n<45?'early ':'late ')+c.status
  counts[key]=(counts[key]||0)+1
  if(n>=45 && (c.calls??c.modelCalls)===0) zero.push(n)
}
console.log(counts,zero.length,unmatched)
const hash = b => require('node:crypto').createHash('sha256').update(b).digest('hex')
for(const arm of ['B','C']){
  const folder=root(44)+'paired/'+arm+'/review/revisions/'
  const rev=folder+fs.readdirSync(folder)[0]+'/'
  const metrics=data(44,'checkpoint.json').metrics[arm]
  const bytes=fs.readFileSync(rev+'receipts.json')
  const attempts=Object.values(JSON.parse(bytes)).flat()
  const events=fs.readFileSync(rev+attempts[1].attempt_dir+'/events.jsonl')
  const usage=JSON.parse(events.toString().trim().split('\n').at(-1)).usage
  console.log(arm,hash(bytes)===metrics.receipt,hash(events)===metrics.events,
    attempts.map(a=>a.model),attempts[1].elapsed_ms,usage.input_tokens+usage.output_tokens)
}
for(const n of [87,90]){
  for(const [arm,rows] of Object.entries(Object.groupBy(data(n,'pair.json').rows,r=>r.arm))){
    const sum=k=>rows.reduce((s,r)=>s+(r[k]||0),0)
    console.log(n,arm,rows.length,sum('pathMatches'),sum('valid'),sum('offline'),
      rows.filter(r=>r.type==='tree'&&r.accepted).length,
      rows.filter(r=>r.type==='blob'&&r.same).length,sum('total'))
  }
}
```

Revalidate on archive change, amended ledger, new control or changed policy. Reconcile raw receipts before accepting a new cost claim. Related opportunities [PI-10](../opportunities/backlog.md) and X05–X06. The audit itself needs no provider or new service.
