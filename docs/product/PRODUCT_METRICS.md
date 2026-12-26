# Product metrics

A good review helps someone make a correct, defensible decision while making remaining uncertainty visible. Use a profile of outcomes. Never trade away a mandatory check for a lower cost or average away a serious miss.

## Measurement contract

Define the independent case, revision, eligible population, required obligations, stopping rule and observation window before measuring. Report raw numerator, denominator, missing count and uncertainty. A fraction below is a proportion, multiply by 100 for percent. A distribution uses every eligible observation in its stated cohort. Zero denominators and unavailable mandatory data yield UNKNOWN. Keep failures and exclusions in the ledger. No silent complete-case replacement.

Segment all review measures by mode (diff-only, approved SPEC, provisional intent, repository), project, language, size, model, configuration and revision. Add the row-specific split below. Segment human tasks by role, experience, task, viewport and input method. Suppress identifying small cohorts. These are measurement definitions, not promises of current telemetry.

### Data sources

- **L** Independent, blinded labels with scope, trigger, path, revision, severity, clean controls and expected behavior. Match 1:1 under a locked rubric. TP is a matched finding, FP an adjudicated unmatched finding, FN an unmatched expected defect. Resolve plausible new defects independently before freezing conclusions. Keep disagreements visible.
- **P** Frozen plan, required checks, validated packets, report and original source. Inspect [validation](../../src/lib/validate.js) and [scoring](../../src/lib/eval.js) before assuming an existing counter has this meaning.
- **T** Raw attempts, receipts, terminal states and timestamps, reconciled with [measurement helpers](../../src/lib/eval-measure.js). Include retries, repairs and failures. Record cache and pricing assumptions.
- **H** Proposed consented [human study](UX_PRINCIPLES.md) with independent task rubric and event log. **U** Proposed opt-in usage cohort with eligibility, exposure and privacy controls. Availability unknown for both.

## Quality

| ID and definition | Formula and unit | Source, method and extra split | Limitation and guardrail | Missing data |
| --- | --- | --- | --- | --- |
| M01 Review quality on critical defects | Matched critical labels / all expected critical labels, % | L+P, audit each miss by severity | Rare events. List every loss against each baseline alongside M03–M07 | No critical labels → UNKNOWN |
| M02 Business correctness of review judgments | Correct assessments / all required labeled business scenarios, % | L+P, compare predicted consequence to owner-approved outcomes by rule and exception | Include compliant and violating cases, show each separately. Missing answer earns no credit | Missing authority → UNKNOWN, list open rules |
| M03 Precision | ΣTP / all emitted in-scope findings, % | L+P, one-to-one match by severity | Equals TP/(TP+FP) with complete adjudication. Freeze emitted set and retain duplicates | Unresolved labels block definitive estimate |
| M04 Recall | ΣTP / Σ(TP+FN), % | L+P, check expected set by dimension | Limited to labeled universe. Include unfinished cases | Incomplete expected set → UNKNOWN for overall recall |
| M05 Required coverage | Accepted, evidenced required IDs / all applicable required IDs, % | P, reconcile planner with validation by unit and caller | Separate files, checks and ranges. Never remove capped work or count a placeholder | Missing plan → UNKNOWN, missing row stays uncovered |
| M06 Unsupported findings | Findings lacking required support / all emitted findings, % | P+L, audit trigger and consequence by stage | Unsupported need not be false. Report raw and final stages separately | Missing proof counts unsupported, unavailable inventory → UNKNOWN |
| M07 Evidence validity | Valid required evidence items / expected evidence items, % | P, verify source, revision, quote and role by evidence kind | Correct text alone cannot prove behavior. Retain rejected attempts | Missing required item invalid, unknown inventory → UNKNOWN |
| M08 Duplication | Σ(cluster size − 1) / emitted findings, % | L+P, adjudicate common cause and remedy by role | Similar wording may hide distinct effects. Preserve originals | Unresolved clusters → report bounds or UNKNOWN |

## Human outcomes

| ID and definition | Formula and unit | Source, method and extra split | Limitation and guardrail | Missing data |
| --- | --- | --- | --- | --- |
| M09 Reviewer productivity | Correctly resolved tasks / observed reviewer hours | H, timed matched blocks by complexity | Include investigation time and failed tasks. Never rank individuals | Missing time → UNKNOWN |
| M10 Task completion | Unaided correct completions / assigned eligible tasks, % | H, score scripted tasks by action | Separate assisted success. Abandonment remains in denominator | Unobserved outcome unresolved, report bounds |
| M11 Time to decision | Median and p95 seconds from presentation to defensible decision across started tasks | H, record timestamps by decision | Censor unfinished tasks and report completion alongside. Never call a quick wrong choice success | Unknown endpoint → censored at last observation, unsupported percentile UNKNOWN |
| M12 User errors | Tasks with a rubric-defined error / observed tasks, % | H, independent review by error class | Track unsafe approval separately, distinguish product failure | Incomplete traces flagged, show unresolved count |
| M13 Backtracking | Unnecessary returns / observed task attempts, returns per attempt | H, code navigation events by destination | Deliberate evidence checks are valuable. Confirm intent with participant | Unclassifiable returns separate, missing trace → UNKNOWN |
| M14 Feature adoption | Unique eligible exposed users completing target action / unique eligible exposed users per fixed window, % | U, deduplicate within consented cohort by feature and tenure | Selection bias. Exclude bots, separate repeat use, no hidden tracking | No consent, exposure or stable denominator → UNKNOWN |

## Operation

| ID and definition | Formula and unit | Source, method and extra split | Limitation and guardrail | Missing data |
| --- | --- | --- | --- | --- |
| M15 Token consumption | Total metered tokens / started runs, tokens per run | T, reconcile provider fields by stage and cache | Preserve input, cached and output breakdown without double counting subsets | Missing usage → incomplete total, no savings claim |
| M16 Model calls | Dispatched attempts / started runs, calls per run | T, reconcile dispatch with receipt by retry reason | Distinguish queued work and actual attempts. Include failed calls | Unreconciled attempts → UNKNOWN |
| M17 Inference cost | Σ(billable units × dated unit price) / started runs, currency per run | T, verify tariff and units by provider | Separate engineering, local compute and subscription costs. No inferred discounts | Missing price or usage → UNKNOWN |
| M18 End-to-end latency | Median, p95 and p99 of terminal time − request time, seconds per started run | T, wall clock by concurrency and terminal state | Include queue time, avoid summing parallel jobs. Separate censored runs and sparse tails | Missing timestamp → flag incomplete distribution |
| M19 Reliable completion | Complete runs meeting locked execution criteria / all scheduled attempts at run level, % | T+P, reconcile schedule by failure reason | Model retries stay inside a run. Count blocked, timed out and incomplete separately. Completion cannot establish correctness | Missing result never earns completion, missing schedule → UNKNOWN |
| M20 Stability | Mean pairwise Jaccard of stable finding IDs within each repeated case, then mean across cases | L+P, compare repeats by case and model | Stable errors remain errors. Lock empty-set treatment under active policy | Missing pairs or undefined denominator → UNKNOWN unless policy defines it |

Finding acceptance is a separate disposition signal. Editing for tone, rejecting on scope or overlooking a defect can all change acceptance without changing correctness.

## Comparison and policy boundary

Use the approved Engineering Charter and active experiment policy when available. This edition was checked against local v2. It creates no thresholds, sample-size exceptions or release permissions. Historical fixed-set rules cannot establish v2 eligibility. Do not infer that the public checkout contains the local controller extensions.

1. Lock independent pilot, sample rationale, positive and clean cases, holdout identities and use limits, rubric, obligations, configuration, environment, budget, minimum effect, non-regression bounds and rollback before seeing candidate outcomes. Preserve all attempts.
2. For a model experiment use the same explicitly configured model and effort for A direct Basic, B original ARW, C best accepted ARW for the scope and D candidate. Report D−A, D−B and D−C separately. Keep B0 and the current B* identifiable. An absent baseline stays unresolved.
3. For quality use paired differences. For resource savings use one minus candidate mean divided by control mean on paired runs. Respect the active policy's clustered resampling, repetitions, confidence bounds and minimums. Repeated calls on one PR do not create independent PRs. Keep UX tasks distinct from inference benchmarks.
4. Missing mandatory evidence, insufficient independent samples, ambiguous intervals or unreconciled usage cannot support KEEP. A lost mandatory check or critical regression blocks release. Preserve negative results. KEEP remains a recommendation subject to independent review and explicit authorization. Cross-model and frontier comparisons remain NOT_EVALUATED.
