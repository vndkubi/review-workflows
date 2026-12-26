# Product knowledge in autonomous engineering

[Working agreement](../AGENTS.md) · [Product entry point](product/README.md) · [Research index](research/INDEX.md)

Start offline with `node scripts/experiment.js readiness` and `node scripts/experiment.js protocol`.
Readiness checks prerequisites. Even an empty blocker list confers no authority to spend, commit or push.

An explicit, sourced grant for `gpt-6-luna` may set `program.tokens` to the JSON string
`"unlimited"` instead of a positive integer. This removes the aggregate token ceiling only.
Missing or null tokens do not confer a grant. Keep reconciled `priorTokens`, engineering minutes,
minimum effects, and each trial's pilot, reservation and stopping rules. Readiness reports
prior, consumed and reserved tokens separately for unlimited grants. Pending usage stays reserved
until receipts reconcile. The policy digest binds the choice at registration.
An uninitialized clone can still run offline tests. Never initialize a simulation over a live registry.

## Ownership

| Question | Canonical owner |
|---|---|
| Where, why now, how to design? | [Vision](product/PRODUCT_VISION.md), [strategy](product/PRODUCT_STRATEGY.md), [principles](product/PRODUCT_PRINCIPLES.md) respectively |
| What exists, what matters and how to measure it? | [Capability map](product/CAPABILITY_MAP.md), [quality model](product/QUALITY_MODEL.md), [metrics](product/PRODUCT_METRICS.md) |
| Which opportunity next? | [Roadmap](product/ROADMAP.md) owns order and O IDs. [Research](research/INDEX.md) owns sources, applicability, hypotheses and counterevidence |
| Why this implementation? | Architecture decisions in the relevant design document. Controller decision AE-01 below |
| What is allowed? | Local docs/autonomous/ENGINEERING_CHARTER.md and LIGHTWEIGHT.md govern engineering and measurement. RELEASE.md owns release conditions. Missing or conflicting authority stops release |
| What happened and where to continue? | Local runs/autonomous/checkpoint.json holds the history ledger and current records. sequence.json guards ordering. Inspect via history, status and resume |

## AE-01 · Extend the v2 controller

One trusted controller, one standalone target checkout and one registry per program. Multiple clones cannot share a grant safely without external reconciliation. The controller never dispatches inference.

```text
Interface        scripts/experiment.js → typed command, ID and JSON
Logic            controller → product contract → benchmark and paired statistics → gate
State            store → locked checkpoint, history, content-addressed objects, reports
Reliability      Git trees, revalidation, separate attestations, remote SHA, scoped B*
```

The trusted parent pins both documentation trees and an explicit roadmap row. A candidate cannot nominate itself through its own documentation. Read only relevant topics and retain the supporting locator. A roadmap row alone supplies neither approval nor proof of demand.

1. Select one complete user task. Inspect evidence, previous attempts and shared blockers. Lock the hypothesis, test, pilot, independent labels, limits and fallback with register **before editing**. Freeze the content without a commit. Each changed path must be in the contract.
2. Submit offline proof before reserve. Plan describes all scheduled arms. An authorized runner retains raw receipts including failures. Measure once per batch and reconcile omissions against the same receipts. Compare reproduces the calculation.
3. Report shows the pre-signature state. Deliver it in Vietnamese. Bind reviewer and release signatures to the exact evidence, report and release scope. Recompute gate at each mutation. A statistical recommendation alone cannot release.
4. Commit and push are separate authorized commands. A pending push requires verify-remote before any retry. A matching remote SHA is checkpointed before baseline promotion. Inspect historicalStages for the verified release and stages for current eligibility. A promoted record cannot release twice.
5. On interruption use status ID, then resume ID. Check branch, HEAD, index, worktree, grant, phase, evidence hashes and changed inputs. Never replace a pending batch with a new ID. Preserve receipts and prior failures. Park only with reason, missing evidence and next action. Resolve common blockers before another dependent proposal.
6. At close record the decision and limitations in the ledger and checkpoint. Review roadmap order and related research. Update capability status only with reproducible implementation evidence. Record design changes in the relevant decision and amend metrics only for an approved definition change. Keep vision stable. Route any edits through normal review.

Keep raw evidence, reports and trusted policies local. Preserve original runner artifacts referenced by objects independently of temporary scratch. Back up checkpoint, sequence and objects together. Only sanitize and publish durable knowledge after review. Never use a documentation change to bypass a product gate.

| Boundary | Cost and risk | Recovery |
|---|---|---|
| Git snapshots | Tree reads and hashing scale with input bytes. Drift invalidates evidence | Preserve user edits and freeze a new candidate after re-registration |
| Paired estimates | CPU scales with draws × clusters per comparison. Revalidation repeats work under the lock | Avoid concurrent mutation. Missing or degenerate estimates stay inconclusive |
| Evidence | Storage grows with attempts and reports. Signatures bind bytes, external reviewers establish provenance | Keep originals and reconcile before retry |
| Remote | Network acknowledgement can be lost. Throughput and p95/p99 are unmeasured | Keep the previous B* until verified |

A local controller cannot enforce external Git commands, human independence, a provider spending cap or report delivery. Use trusted operators and independent checks. Never infer these from a filename or a model verdict.
