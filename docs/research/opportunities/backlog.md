# PI-10 · Which MVP can change a real decision and plausibly ship?

2026-12-26 · PROPOSAL. Read [priors](priors.md) before reviewing this update. No interventions or model comparisons ran. IDs extend the [product roadmap](../../product/ROADMAP.md). Metrics live in [Product Metrics](../../product/PRODUCT_METRICS.md). Impact grades refer to proposed outcomes, separate from confidence in the observed problem.

## Decision

1. **O13 · Bind code citations to file objects.** First engineering MVP for verification. A reproducible contract mismatch with a cheap independent oracle outranks speculative improvements. Confirm reachability in a full packet before committing to a product change.
2. **O02 · Distinguish failure navigation from finding navigation.** First user study. Existing links reduce scope. Human confusion remains unmeasured. Move this first if O13 cannot reach any material decision.
3. **O01 · Show a distinguishing business example at a consumer.** Largest direct ambition for correctness. It ranks third because an independently adjudicated corpus and valid caller path are harder to obtain. A generic prompt has weak local precedent.

None is release-ready. If the only available route requires a primary metric the change cannot affect, resolve that mismatch before funding a live run. A small product diff can still have a large verification cost.

## Comparative options

| ID | Keep current | Remove or simplify | Reuse or integrate | Distinct mechanism and selection |
| --- | --- | --- | --- | --- |
| O13 | Trust the current read and downstream filtering | Remove acceptance of non-file reads at the evidence boundary | Reuse typed batch reads with explicit missing states | Enforce a blob-only cold read with parity checks. Prefer narrow proof before broader cache change |
| O02 | Keep existing recommendation, verification and blocker action | Remove repeated explanatory copy after comprehension checks | Reuse Diagnostics and Findings destinations with explicit labels | Task-specific routes for failed execution and blocking claim. Test wording first |
| O01 | Keep current diff and caller review | Remove unsupported policy assertions, ask one clarification | Link approved test example and precise consumer | Compare a boundary witness derived from owner-approved examples with existing context. Avoid extra generation |
| O14 | Keep current path handling | Exclude ambiguous headers with a visible gap | Reconcile headers to Git name-status records | Explicit decoder and provenance for each side. Do not bundle with O13 |
| O15 | Keep current profile hints | Drop irrelevant optional prose | Link a trusted external contract | Explain inclusion of one downstream obligation with revision and authority |
| O16 | Keep existing eval intake | Exclude repeated heads from independent counts | Reuse case and merge-base checks | Preflight case aliases and label applicability before budget allocation |
| O17 | Keep full repair | Remove optional retransmission | Reuse frozen evidence IDs | Scoped correction only when strict preservation can be proved |

## Decision cards

Each row supplies a falsifier. “Zero” is the budget for the next offline step. No live allocation exists. For a later claim requiring inference use the [same-model contract](../lightweight-models/evaluation.md). The floor there is in arm-runs, actual calls and tokens remain unknown. A UI-only task study uses no model. It grants no release exception.

| ID and persona | Evidence, behavior now → desired | MVP and existing dependency | Primary measure and feasibility | Guardrails and rejection | Luna, estimated cost, rollback, confidence |
| --- | --- | --- | --- | --- | --- |
| O13 P05 P12 | [PI-05](../software-assurance/evidence.md), tree listing accepted → file-backed claim or explicit gap | R10, Git read and validateEvidence. One cold-read contract. Requires reachable fixture and diagnostic tests | M07 by type, exact Git oracle, high offline feasibility | No tree accepted, no previously valid blob lost, preserve denial reasons and no new calls. Stop if unreachable or diagnostics regress | Zero, moderate engineering. Withdraw candidate, restore baseline and refresh stale context. High issue confidence, L1 user benefit |
| O02 P05 P06 | [PI-06](../ux/reviewer.md), adjacent failure and blocker signals → correct first destination | R20, current navigation and a copy-only matched prototype. Recruit busy and unfamiliar readers | M12 wrong first action per assigned task. Medium feasibility with consent | Preserve M10, evidence access, keyboard focus and no automatic decision. Reject if current labels already work or action errors shift | Zero, small UI cost plus moderate study. Discard prototype. High observation confidence, L1 effect |
| O01 P03 P05 P09 | [PI-03](../code-review/humans.md), [L96](../software-assurance/history.md), path may lack rule → distinguish changed consequence | R07 R08, one approved example at one reachable consumer. Requires independently labeled positives and clean controls | M02, then M04 for labeled business defects. Low until owners and scope verified | No invented policy or caller, no critical loss, retain M05 M06. Reject if witness leaks labels or no input separates behavior | Zero for oracle design, later funded comparison needed. Medium to large. Remove added excerpt. Medium mechanism confidence, L1 |
| O14 P01 P12 | PI-05, Git inventory and patch disagree → faithful file identity | R03 R10, one header decoder and name-status reconciliation. Requires rename and encoding fixtures | Correct path pairs / expected pairs, then M07. High fixture feasibility | Preserve real a/ and b/ prefixes, deleted paths and original bytes. Reject ambiguous matches or new omissions | Zero, medium. Isolate patch and revert to old parser with disclosed limits. High observed, L1 impact |
| O15 P07 P13 | [PI-09](../architecture/profiles.md), inferred system shape → explain why a dependency matters | R08 R26 R33, read-only provider contract reference for one adapter | M05 on independently required downstream obligations. Medium with authorized external fixtures | No undeclared reads. Reject if stale edges are treated as execution or override policy | Zero for fixture. Medium adapter upkeep. Disable reference and retain unknowns. Medium evidence, L1 |
| O16 P06 P11 | PI-04 L96–97, repeated heads and uncertain scopes → accountable sample | R17, compare one manifest against Git before scheduling. Reuse L97 investigation only after checking final state | Invalid cases correctly classified / independently marked invalid cases, with clean rejection rate. High offline feasibility | Keep exclusions and counts, never rewrite labels. Reject if valid legacy baselines silently disappear | Zero, small to medium. Return to manual audit. Medium evidence, L1 |
| O17 P04 P05 | PI-04 L44 and L93, support IDs lost → valid repair with evidence retained | R10, one mechanically identifiable repair family on copies | M07 and retained valid IDs / original valid IDs. Medium fixture feasibility | Reject lost counterevidence, higher M06, or retry loops. Reject as broad savings project on current incidence | Zero replay, live inference needed for effect. Medium. Disable narrow path. L3 single-pair retention signal, user impact unknown |

## Minimal decision contracts

**X13.** Before implementation, trace whether a tree reference can enter a conforming submitted packet, survive canonicalization and influence report or coverage. Compare current and candidate under identical object IDs and fresh processes. Keep L90 as development only. Add previously unseen repositories and valid controls including mixed encoding, missing paths and related sources. Rehearse L92 diagnostic consumers. If blocked before reaching any decision, downgrade to a defensive invariant and prioritize X02. If reachable, preserve a failing test first in a future authorized task. One failure on a mandatory control stops the candidate. The pending hypothesis is narrower than shipping L90.

**X02.** Independently prepare correct targets for failed execution, blocked finding and both together. Compare existing UI with a single label change on counterbalanced unseen tasks, including keyboard and narrow conditions. Lock the sampling rationale, error reduction of practical interest and completion guardrail before recruitment. A faster wrong answer loses. A zero-error control makes further error reduction unidentifiable.

**X01.** First confirm a recoverable miss with an approved expectation, discriminating input and reachable consumer. Freeze one variable, witness availability. Compare unchanged and compatible controls. Keep diff-only cases separate and score unknown authority honestly. Reconcile labels in both directions before any Luna dispatch. Reject a witness that reveals the expected defect rather than legitimate user input.

For the following preflights use the existing workflow as control and isolate one mechanism per test. Stop on ambiguity, missing authority, inconsistent receipts or the registered ceiling. No automatic rerun.

- **X14.** Cross quoting and prefix settings on unseen renames, nested a/ and b/ folders, additions and deletions. Compare exact path pairs, then check every eligible anchor independently.
- **X15.** Give the profile one approved downstream contract. Include a stale version and a missing consumer as controls. Compare independently required checks selected and the number of unsupported exclusions.
- **X16.** Prepare independently identified duplicates, distinct heads, merge-base exceptions and labels on legitimate unchanged callers. Count rejection errors as well as detection. A label outside the diff deserves inspection, never automatic deletion.
- **X17.** Replay prior drafts with one mechanical correction and a counterexample that removes valid evidence. Compare retained IDs, actual quoted bytes and validation. Reject any broader mutation.

## Reversal conditions

The most consequential alternative explanation is that these are artificial edge cases. Estimate real incidence through authorized local metadata and a sample of resolved source types, without collecting source text. Do not infer defect prevalence from 16 deliberately chosen directories. If reachability is absent, advance O02. If domain owners provide validated misses at scale, O01 may outrank both. If release infrastructure stays unresolved, prioritize O16 as enabling work and retain product priorities. Reassess after every new independent counterexample or policy revision.
