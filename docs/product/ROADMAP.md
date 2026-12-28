# Product roadmap

Decision order for this edition. NOW means investigate first. No date, budget or feature approval is implied. [Strategy](PRODUCT_STRATEGY.md) owns prioritization, [evidence](README.md) owns E IDs, [capabilities](CAPABILITY_MAP.md) own R IDs, [metrics](PRODUCT_METRICS.md) own M IDs. X IDs below are local study proposals unless explicitly identified as existing tests.

All forecast effects remain unmeasured. L0 denotes an idea and L1 a plausible mechanism. External research about a problem cannot establish local treatment effects. Read “outcome” as the change sought.

## NOW

Research update, 2026-12-26. Read [PI-10](../research/opportunities/backlog.md) for competing mechanisms, evidence strength, stopping rules and conditional funding. These are investigation priorities. No implementation or release is authorized.

| ID and problem | Evidence and research | Outcome and MVP boundary | Measurement and study | Dependencies and risks | Status |
| --- | --- | --- | --- | --- | --- |
| O13 Reviewer may receive a listing as source evidence | [PI-05](../research/software-assurance/evidence.md), Q25, 16/16 tree controls accepted by the helper | Bind cold code reads to file objects. First prove full-packet reachability | X13, M07 and valid blob controls. Git oracle available | R10, diagnostic consumers and mixed encoding. Reject any valid control loss | Reproduced helper behavior, L1 product impact |
| O02 Readers may confuse a failed step with a blocking finding | [PI-06](../research/ux/reviewer.md), E3, E5 | Correct first destination. Compare explicit action wording with existing coverage and navigation | X02, M10–M13. Requires representative humans | R20, fixed snapshots. Standard demo only, Reviewer mode needs separate checks | L1, first human study |
| O01 Reviewer cannot establish whether a changed rule breaks a caller | E2 R08, [PI-03](../research/code-review/humans.md) and [L96](../research/software-assurance/history.md) | More correctly identified consequences. One approved distinguishing example and one resolved consumer | X01, M02 M04 M05. Needs independent scenario labels | Approved examples, frozen graph. Risk of spurious edges and label leakage | L1, verify misses first |
| O03 Author may need only unstaged tracked edits | E1 E2 R03 R04, [P01](USER_PERSONAS.md). Frequency unknown | Correct snapshot selection. Compare existing explanation with one explicit scope preview before adding a selector | X03, M10 M12 and Q26. Git oracle available | Mixed index fixtures. Risk of confusing excluded files | L0 demand, L1 mechanism, discovery only |

Investigate O13 first. If no material decision can be affected, move O02 first. O01 needs independent labels. O03 remains discovery only. Revisit after observing mixed-edit errors. O14–O17 remain [research options](../research/opportunities/backlog.md) pending evidence and feasibility.

## NEXT

| ID and problem | Evidence and research | Outcome and MVP boundary | Measurement and study | Dependencies and risks | Status |
| --- | --- | --- | --- | --- | --- |
| O04 Legacy maintainers cannot tell which edges are unresolved | R08, [architecture](../architecture.md), Q23 | More accurate impact judgments. Show one adapter's unsupported edges | X04, M04 M06 with downstream fixtures | Independent call-path oracle. Dynamic dispatch ambiguity | L1, contingent on X01 |
| O05 Repair work can consume lightweight budgets | R05 R12, E3, [reviewer experiments](../reviewer-experiments.md) | Lower total cost at protected quality. Reuse one validated excerpt in a bounded repair | X05, M15–M19 and quality profile. Needs complete receipts | Stable source binding. Risk of stale evidence | L1, measure avoidable share first |
| O06 Interrupted reviews leave uncertainty about safe continuation | R05 R10 R12, Q24 | Fewer incorrect resumptions. Explain one failed prerequisite using existing checks | X06, M12 M19. Fixture feasible | Preserved manifests. Risk of repeat billing | L1, test recovery first |

## LATER

Code Review remains the priority in NOW and NEXT. These two research questions share [PI-12 · Test design and composition](../research/sdlc/test-design-and-composition.md). They have no delivery date or implementation mandate. The [expansion criteria](PRODUCT_STRATEGY.md#maturity-and-expansion) apply independently to each.

| ID and problem | Evidence and research | Outcome and MVP boundary | Measurement and study | Dependencies and risks | Status |
| --- | --- | --- | --- | --- | --- |
| O07 QA may reconstruct review examples manually | R07 R13 R21, [P08](USER_PERSONAS.md), demand unknown | Derive one distinguishing example from an external rule. Compare a manual case and Gherkin for the same decision | X07, M02 M09. QA supplies independent expected results | Inferred behavior can become a false assertion | L0, standalone test design |
| O08 Teams may need different lifecycle sequences | R22 R23, [horizon](PRODUCT_VISION.md) | Let users start externally, branch into two compatible outputs and stop at either one. Paper study only | X08, M10 with external inputs | Ownership, revision identity, consent and adapter upkeep | L0, explore after recurring demand |

Possible follow-ups if the studies succeed include mapping examples to existing unit and integration tests, identifying missing assertions during review and tracing changes across versions. Evaluate test code generation, pre-implementation design review and repository-wide assurance separately. None is a prerequisite for reviewing a diff. A visual builder remains speculative.

## DEFERRED

| ID and problem | Evidence and research | Outcome and MVP boundary | Measurement and study | Dependencies and risks | Status |
| --- | --- | --- | --- | --- | --- |
| O09 Unclear value of adding a mandatory retrieval service for legacy context | R08, [lightweight principle](PRODUCT_PRINCIPLES.md). No incremental evidence | Test whether existing source lookup suffices on unresolved paths | X09, M04 M17 M18, paired data missing | Provider, storage and privacy burden | L0, defer service, optional exploration only |

## REJECTED

| ID and problem | Evidence and research | Outcome and MVP boundary | Measurement and study | Dependencies and risks | Status |
| --- | --- | --- | --- | --- | --- |
| O10 Reduce waiting by letting the model approve REVIEW | E4 R11, [human control](PRODUCT_PRINCIPLES.md) | Preserve accountable decisions. No automation MVP | X10, refusal fixture, M12 for adjacent UX only | Violates decision authority regardless of speed | Rejected by policy |

## SHIPPED

Shipped here means present at the pinned source revision. Distribution, adoption and effectiveness remain unverified.

| ID and problem | Evidence and research | Outcome and MVP boundary | Measurement and study | Dependencies and risks | Status |
| --- | --- | --- | --- | --- | --- |
| O11 Author needs preflight before model use | R01, [offline guide](../offline-checks.md) | Inspect staged leads without model dispatch | X11, E2 offline fixture, M16 and Q26 | Git index. Leads could be overinterpreted | Implemented, fixture verified |
| O12 Maintainer needs scope beyond one PR | R05, [repository guide](../repository-review.md) | Inspect committed scope and report unfinished ranges | X12, E2 repository fixtures, M05 M19 | Revision, budget. Incomplete files may be misread | Implemented, fixture verified |

## Study cards

For all new studies, freeze the control, one changed variable, independent answer key, sample rationale, primary outcome, meaningful effect, safety bounds and resource ceiling before comparison. Apply the [measurement contract](PRODUCT_METRICS.md) to model comparisons. No pilot or holdout is authorized here. Stop at the registered bound, on mandatory regression or loss of provenance. Preserve negative evidence and return to the existing path. Inconclusive results keep the baseline. Do not promote a prototype on fixture results alone.

| Study | Smallest useful comparison | Counterevidence and decision |
| --- | --- | --- |
| X01 | Replay labeled rule boundaries and clean neighbors with and without a linked caller. Keep diff-only separate from approved rules | If no reachable misses exist, stop. If links increase unsupported claims, retain the original path |
| X02 | Existing view versus explicit destination wording. Counterbalance failed-step and blocking-finding tasks | Continue only for fewer errors without worse completion or hidden evidence. If readers already decide correctly, stop |
| X13 | Compare current and blob-only source reads with independently typed objects, complete packets and diagnostic consumers | Stop on a lost valid citation, ambiguous object type, stale reuse or recovery regression. Historical L90 is not a release candidate |
| X03 | Current text versus a file-level preview on staged-only, unstaged-only and mixed tracked files plus an untracked control | Compare chosen set to Git. If existing modes meet observed jobs, stop before building a new selector |
| X04 | Existing impact view versus explicit unresolved edges on independently traced consumers | Reject if unfamiliar readers infer execution from static reachability |
| X05 | Reconcile attempt share offline, then compare unchanged repair with excerpt reuse only if potential savings justify cost | Stop if upper bound cannot meet approved minimum or evidence changes |
| X06 | Present the same interrupted fixture with and without a prerequisite explanation | Reject if users retry stale or already completed work |
| X07 | Compare manual preparation with one external criterion template. Check the boundary case, the open question and total correction time | Stop if QA cannot derive a distinguishing test independently or an inferred result becomes binding |
| X08 | Compare manual handoff with a paper contract on one real job. Start with an external artifact, reorder rows, then change one rule | Stop if upstream ARW state is required, stale results carry over or demand is isolated |
| X09 | Compare current lookup with manually supplied authorized context on known misses | No incremental corrected cases leaves service deferred. A gain alone does not justify infrastructure |
| X10 | Existing gate-invalid fixture checks rejection of invalid approval | A refusal regression requires investigation. No live auto-approval trial |
| X11 | Existing p3c-offline-check fixture contrasts staged and working content | Unexpected model access or scope drift invalidates the contract |
| X12 | Existing repository-review fixtures exercise limited and interrupted work | A partial file counted complete invalidates coverage |
