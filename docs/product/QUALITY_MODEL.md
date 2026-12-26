# Review quality model

Think of a parcel receipt. It proves delivery to an address. Whether the box contains the right part requires a separate check. In ARW, packet acceptance, claim support and permission to act are separate decisions.

## Evidence semantics

This vocabulary is for analysis and product design. Keep original fields and values intact. Attach any interpretation to a specific proposition with revision, evidence, limitations and reviewer. An observation of a failed expectation can itself be VERIFIED.

| Interpretation | Minimum basis | Runtime relationship |
| --- | --- | --- |
| VERIFIED | Independent replay or authoritative deterministic proof of this exact proposition under named conditions | A matching frozen quote can verify text, never automatically the reported behavior |
| SUPPORTED | Relevant attributable evidence and a defensible causal path, incomplete independent confirmation | A validated finding may qualify after inspecting the path |
| HYPOTHESIS | Plausible mechanism with a falsifiable trigger | Investigate leads or inferred intent before counting defects |
| DISPUTED | Credible incompatible evidence or contested authority | Preserve both sources, resolve scope or seek adjudication. Inspect CONFLICTING_EVIDENCE |
| UNKNOWN | Attempted but evidence insufficient, stale or unavailable | INCONCLUSIVE or ENVIRONMENT_BLOCKED can leave the answer unknown |
| NOT_CHECKED | Applicable obligation has no completed assessment | NOT_RUN, applicable work SKIPPED or unfinished work under BUDGET_EXCEEDED. Retain the reason |
| NOT_APPLICABLE | A documented scope rule excludes the obligation | Require a reason and reviewable exclusion. A graph field alone cannot exclude a business check |

[Driver](../../src/lib/driver.js) lines 41–47 report job execution. EXECUTED_PASS does not certify defect freedom. EXECUTED_FAIL does not establish a product defect. [Behavior comparison](../../src/lib/behavior/execution.js) records observations such as OBSERVED_EQUAL or OBSERVED_DIFFERENCE under specific conditions. [Assurance](../../src/lib/assurance.js) lines 74–85 distinguishes available evidence from behavior and execution. Preserve the [packet schema](../../config/schemas/review.schema.json), [severity rubric](../../config/policies/severity-rubric.md) and [human gate](../../src/lib/runs.js). Never promote an omitted, blocked or unsupported check to pass.

## Select obligations before analysis

Start with [policy](../../config/policies/checklist.md), affected paths, callers, owner-approved contracts and known incidents. Record ID, dimension, scope, authority, required flag, applicability, proof required, initial NOT_RUN, reason and references. Lock the denominator independently of the reviewer. Record new discoveries separately and version scope changes. Keep capped work visible. Compare against the [metrics](PRODUCT_METRICS.md).

The catalog is a selection aid. Candidate checks are proposals, not claims of automated coverage. The oracle is independent only when it has authority outside the candidate output. Record UNKNOWN if it is unavailable. Q24–Q26 add recovery, evidence integrity and scope fidelity because timeout, stale proof and mixed snapshots change decisions even when the business logic is correct (E1–E4).

| ID and scope | Applies when | Required evidence | Potential independent oracle | Common false positive | Limit | Regression risk | Candidate deterministic check | Human judgment |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Q01 Functional correctness | Branch or algorithm changes | Input, path, actual output | Reference example | Unreachable branch | Paths incomplete | Boundary inversion | Boundary table | Intended outcome |
| Q02 Business correctness | Domain rule or exception | Approved rule, actor, consequence | Owner-signed examples | Assumed policy | Tacit rules | Wrong refund | Compare exact amounts | Resolve exceptions |
| Q03 Requirement conformance | Binding criterion exists | Versioned criterion and observed result | Acceptance fixture | Stale SPEC | Ambiguity | Omitted condition | Trace IDs and revisions | Decide authority |
| Q04 Architecture conformance | Module boundary changes | Edge and approved constraint | Architecture decision record | Allowed adapter | Runtime wiring | New coupling | Dependency direction | Approve exception |
| Q05 Data integrity | Persisted representation changes | Before and after records, invariant | Independent reconciliation | Nullable by design | Sample bias | Lost precision | Round-trip fixtures | Acceptable loss |
| Q06 Transaction | Multi-step write | Commit and rollback traces | Expected atomic state | Compensated operation | Store-specific behavior | Partial write | Compare post-failure state | Atomicity boundary |
| Q07 Concurrency | Shared mutable state | Interleaving and affected outcome | Controlled scheduler | Serialized upstream | Rare schedules | Lost update | Replay fixed schedule | Feasible ordering |
| Q08 API compatibility | Public interface changes | Old and new schemas, consumer | Consumer-owned tests | Private endpoint | Unknown clients | Changed defaults | Schema diff | Version promise |
| Q09 State transition | Lifecycle or workflow | Prior state, event, resulting state | Approved transition table | Valid recovery path | Hidden events | Skipped gate | Enumerate allowed edges | Exceptional states |
| Q10 Approved security controls | Named approved control applies | Control ID and supplied attestation | Independent control assessment | Wrong control scope | Supplied records only | Required assurance lost | Check record revision and presence | Qualified owner decides adequacy |
| Q11 Privacy | Personal data handled | Purpose, fields, retention rule | Approved data inventory | Synthetic field | Unseen sinks | Overcollection | Compare declared field sets | Necessity and consent |
| Q12 Reliability | Dependency can fail | Failure mode and recovery trace | Service objective and fixture | Expected cancellation | Environment drift | Retry loop | Assert retry bounds | Acceptable degradation |
| Q13 Performance | Hot path or volume changes | Paired workload and resource traces | Locked benchmark | Cold cache | Hardware variance | Tail slowdown | Compare distributions | Realistic workload |
| Q14 Maintainability | Shared logic evolves | Duplicated rules and change history | Maintainer-reviewed change task | Intentional isolation | Proxy metrics | Divergent fixes | Detect repeated rule tables | Cohesion and ownership |
| Q15 Testability | Behavior or test seam changes | Distinguishing test and expected failure | Independent regression case | Equivalent coverage elsewhere | Hidden fixtures | Vacuous pass | Compare expected outcomes | Oracle relevance |
| Q16 Observability | Operational signal changes | Event schema and trace | Operator runbook | Renamed dashboard | Sampling | Silent failure | Required field check | Actionability |
| Q17 Accessibility | Interaction changes | Focus order, names and task trace | WCAG criteria and assistive task | Alternate valid name | Automation incomplete | Keyboard trap | Inspect accessible names | Real task completion |
| Q18 Localization | Locale-sensitive output | Locale, text, date or amount | Approved translations and samples | Intentional fallback | Regional variants | Wrong timezone | Locale fixture matrix | Meaning and tone |
| Q19 Configuration | Defaults or overrides change | Effective settings and precedence | Approved config matrix | Test-only override | Private deployments | Silent mode switch | Parse and compare defaults | Supported combinations |
| Q20 Deployment readiness | Rollout or migration | Sequence and rollback evidence | Release rehearsal | Deliberate phased rollout | Environment mismatch | Mixed-version outage | Validate step dependencies | Stop criteria |
| Q21 Documentation | Public behavior changes | Guide, version and actual interface | Executable help or example | Historical guide | Hidden prerequisites | Invalid onboarding | Check links and flags | Reader comprehension |
| Q22 Backward compatibility | Saved data or older clients | Prior artifact and upgrade path | Archived fixture | Explicit sunset | Missing versions | Unreadable history | Read old fixtures | Support window |
| Q23 Cross-component impact | Shared symbol or contract | Resolved caller and changed behavior | Downstream test | Name-only match | Dynamic calls | Consumer break | Compare resolved edges | User reachability |
| Q24 Recovery and idempotency | Repeat, resume or cancel | Attempt ledger and resulting effects | Independent final-state count | Intentional replay | External side effects | Duplicate action | Compare operation IDs | Safe retry boundary |
| Q25 Evidence integrity | Decisions reuse artifacts | Revision, object type, quote, digest and origin | Original pinned source and independent Git type | Legitimate refresh | Printable text can be a tree listing | False code citation or stale approval | Check blob identity and parity across cold and warm reads | Source authority |
| Q26 Scope fidelity | Multiple snapshots, renames or exclusions | Exact old and new path identities, selected tree and exclusions | Independent NUL-delimited Git manifest | Intentionally excluded file | Encoding and side prefixes can be ambiguous | Review wrong edits | Compare path pairs, change kinds and blob sets | Intended scope |

The [PI-05 probes](../research/software-assurance/evidence.md) motivate Q25–26. Test both invalid objects and valid file controls. Preserve separate states for absent paths, undecodable content and unsupported object kinds. A partial or failed lookup cannot justify absence of impact. These are evaluation criteria, not new packet fields.

Example: a patch changes rounding. Without an approved rounding rule, verify the changed arithmetic under Q01, mark Q02 UNKNOWN and record Q03 applicability with the reason. If a ticket exists but is inaccessible, keep its obligation open. With an approved rule, test a distinguishing amount and inspect downstream totals under Q23. A clean test on an amount where both formulas agree cannot settle the dispute.
