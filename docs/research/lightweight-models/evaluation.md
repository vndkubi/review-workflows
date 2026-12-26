# PI-08 · How far can one lightweight model go?

2026-12-26 · UNKNOWN comparative effect on gpt-6-luna. Use the same model for all model jobs. An independent oracle can be a deterministic artifact or a qualified person. No additional model, embedding service, hosted index or frontier judge is assumed.

## Competing results

| Source and access | Evidence | Boundary |
| --- | --- | --- |
| [SWR-Bench](https://arxiv.org/abs/2509.01494), preprint abstract | 1,000 manually checked PRs. Authors report up to 43.67% higher F1 with multi-review aggregation | Model-based evaluation, maximum gain, different systems and call budgets. Not an argument for default extra calls |
| [Intrinsic self-correction study](https://arxiv.org/abs/2310.01798), abstract | Retrying reasoning without external feedback could degrade results | Does not test deterministic ARW validation feedback |
| [JSONSchemaBench](https://arxiv.org/abs/2501.10868), abstract | 10,000 schemas and six frameworks. Distinguishes constraint coverage, efficiency and answer quality | A schema cannot decide a business rule |
| [Calibration study](https://proceedings.mlr.press/v70/guo17a.html) and [SelectiveNet](https://proceedings.mlr.press/v97/geifman19a.html), abstracts | Classification confidence can be miscalibrated. Selective prediction trades risk against answered coverage | Neither validates textual Luna confidence or provides a deployable threshold |
| [PI-04](../software-assurance/history.md) and [PI-07](../context-engineering/selection.md) | L44 demonstrates retained support on one pair. Context experiments show packet count can mask missing support | Candidate efficacy and generalization remain unresolved |

## Division of work

Runtime pins scope, computes obligations, materializes allowed references and counts attempts. Luna explains a causal mechanism and the evidence against it. A human resolves conflicting authority. Preserve the original rejected answer and the repair history. Never let the same answer define its expected result.

| Technique | Mechanism, assumption and reuse | Estimated complexity and cost | Failure mode and experiment |
| --- | --- | --- | --- |
| Structured answer | Constrain shape using [review schema](../../../config/schemas/review.schema.json) when supported | Small for reuse, schema overhead each turn | Correct JSON with false claims. Compare parse, validation, support and M03 separately |
| Evidence grounding | Use [anchors](../../../src/lib/anchors.js) for permitted rows, retain finding quotes | Small, local resolution | Ambiguous path or missing byte. Run PI-05 controls before scoring M07 |
| Candidate filtering | Separate raw claims from displayed clusters using [report](../../../src/lib/report.js) and R10 | Medium, matching and audit storage | Distinct defects disappear. Compare raw, validated and visible M04/M08, inspect every critical loss |
| Bounded repair | [Driver](../../../src/lib/driver.js) and [completion logic](../../../src/lib/packet-completion.js) localize mechanical diagnostics | Medium, model retry can dominate | Diagnostic changes alter repair scope. Replay L44 and L90–92 negatives, reconcile M07 M15–19 |
| Remove optional generation | Compare the same plan with one optional restatement removed. Check actual settings first | Small when available, zero saving if already skipped | Missing synthesis of interactions. Verify obligations, actionable findings and wall time. Default W4 skip leaves no obvious saving |
| Selective abstention | Mark unresolved claims and seek missing authority, retain required denominator | Medium, shifts time to humans | Precision inflated by silence. Report error conditional on answered cases alongside all-case recall and abstentions |
| Calibration | Bin existing confidence labels against blinded outcomes, require independent examples per bucket | Medium, human labeling dominates | Small bins and distribution shift. Report bin counts, observed correctness and intervals. No probabilities invented from enums |
| Independent adjudication | [Evaluation](../../../src/lib/eval.js) plus owner-locked positive and clean examples, one-to-one matching | Large human cost, no model judge | Historical comments miss new true defects. Adjudicate unmatched candidates before inference about precision |
| Stable prompt prefixes | Keep trusted invariants stable, scope data keyed to revision and permissions | Medium, cache savings provider-dependent | Stale reuse or no cache hit. Verify manifest drift rejection and observed cached usage |
| Alternative multi-pass | One additional pass only as a separately funded comparison, preserving one model | High, extra dispatch, merge and repair | Correlated errors and false agreement. Reject if matched-resource control is equal or budget exceeds cap |

No technique in this table has a new Luna measurement. For H1 compare a distinguishing witness against equally sized existing context, then separately test ordering. Include changes that are deliberately compatible. If the witness supplies the answer, the comparison measures leakage.

## Evaluation contract for the next owner

1. Identify original B0 and accepted B* with scope and trusted provenance. Check active controller and primary metric support. A useful engineering invariant may not be an accepted release objective. If incompatible, keep the engineering result separate and resolve policy with the owner. Do not substitute a convenient savings metric.
2. Lock approved-SPEC, diff-only and repository studies separately. Hold back independent PRs or repositories, exclude aliases, backports and pilot reuse. Cover clean and positive cases, serious defects and required caller checks. Preserve labeling provenance and unresolved disagreements.
3. Freeze prompts, executor, effort, settings, input permissions, cache state, run order, budget, stops and rollback. Same gpt-6-luna across A direct, B original, C best accepted, D candidate. Blind assessment and report D−A, D−B, D−C separately. No unauthorized provider fallback.
4. Local v2 requires at least 30 independent clusters and even repetitions starting at two. With one case per cluster this implies **at least 240 arm-runs** for one such comparison, before pilot, retries and repairs. An arm-run may dispatch several jobs. This is a design floor, neither a call quote nor a guarantee of power. Multiple independent workload claims can need more. Estimate calls by summing scheduled jobs and reserved recovery per arm and repeat. Price only with dated tariffs and actual usage.
5. Use approved paired cluster bounds, non-regression rules, critical-loss and all mandatory checks in force. A degenerate interval or insufficient denominator remains inconclusive. If a deterministic change cannot affect the authorized primary endpoint, resolve that mismatch before spending. No benchmark is registered here.
6. Track [M01–20](../../product/PRODUCT_METRICS.md) by workload. Preserve censoring, negative results and missing receipts. Human task tests cannot substitute for model assurance or vice versa. A recommendation is separate from release authority.

**Observed local constraint.** The working-copy extensions at scripts/autonomous/benchmark.js lines 44–47 and scripts/autonomous/paired-stats.js lines 5–6 restrict the primary to precision, recall, completion, stability, tokens, cost or latency with a positive minimum. M07 evidence validity and M12 task errors are not selectable primaries there. These files were local, outside the pinned product revision. A UI or evidence fix could succeed on its intended measure and still have no viable release comparison. Confirm the applicable approved route before scheduling. Do not redefine the endpoint or reduce a threshold after observation.

Re-evaluate on policy, model, effort, prompt, pricing, permissions or label changes. If blocked, continue offline only with a question capable of changing the decision.
