# Product strategy

## Who hires ARW and why

Start with developers who prepare changes and reviewers accountable for a decision, including maintainers inheriting unfamiliar systems. Secondary users supply business intent, test outcomes or risk decisions. See [role hypotheses](USER_PERSONAS.md).

| Situation | Job and obstacle | Desired outcome |
| --- | --- | --- |
| Before opening a PR | Check exactly what will ship despite mixed local edits | Author can identify scope and reproduce a concern |
| Reviewing a cross-module PR | Find consequential behavior hidden behind a small diff | Reviewer can explain the trigger, caller and affected user |
| Reviewing ambiguous intent | Distinguish contract violations from open product questions | Owner can resolve a disputed rule without accepting an invented requirement |
| Taking over legacy code | Bound the unknowns when tests and docs disagree | Maintainer can choose a next check and explain residual risk |

Position ARW as a review tool for teams that need to defend decisions with inspectable evidence under a constrained model budget. Alternatives include manual inspection, a direct model prompt and the existing ARW workflow. No comparative advantage has been established here.

## Bets and priorities

A–F are investment areas. When they compete, protect correctness, business rules, evidence, labels and required coverage first, then useful detection, then human decisions, then resource efficiency, then simplicity. Reliability defects that compromise evidence rise to the first tier.

| Area | Differentiation hypothesis | What would change our mind |
| --- | --- | --- |
| A Review quality | Independent checks separate reachable failures from plausible stories | Blind adjudication finds equal misses or more unsupported claims |
| B Reviewer UI/UX | Visible uncertainty and direct evidence reduce decision errors | Readers still mistake partial work for completion |
| C New review features | Explicit scope choices prevent reviewing the wrong change | Existing controls solve the task equally well |
| D Deep code understanding | Caller and rule traces reveal impact outside a diff | Wrong edges dominate independently checked traces |
| E Lightweight model effectiveness | Smaller bounded tasks preserve quality with one model | Repairs erase savings or critical evidence disappears |
| F Reliability and maintainability | Isolated, replayable steps reduce recovery work | Replays diverge or adapters cost more than avoided incidents |

## Choosing the next opportunity

1. Record the role, decision, affected users, frequency per eligible task, severity and reversible harm. Keep rare critical failures visible. Mark unknown prevalence explicitly.
2. Compare doing nothing, removing a step, reusing an existing surface and building a new capability. State novelty relative to the map, strategic fit and evidence strength. A report of a failure supports the problem, not a proposed remedy.
3. Estimate implementation and independent verification feasibility separately. Name dependencies, time to first usable result, compute and human cost, maintenance owner, regressions and rollback. Unknown cost requires discovery before commitment.
4. Reject violations of human control, privacy or quality policy. Prefer higher consequential impact with stronger evidence and a cheap falsifier. Break ties by reversibility and reuse. Record the strongest objection and what would reverse the order. No additive score.
5. Link the opportunity to a [roadmap experiment](ROADMAP.md) and metric. Require measured end-to-end benefit before prioritizing local optimizations. Revisit on new incidents, policy changes or contradictory evidence.

## Maturity and expansion

| Stage per workload | Evidence to enter | Current assessment |
| --- | --- | --- |
| Inspectable | Reproducible scope and tested evidence contracts | Selected local and review paths meet this narrow bar in the [record](README.md) |
| Decision-ready | Independent positive and negative labels, mandatory checks, reliable recovery, observed human task success | Unestablished across target cohorts |
| Repeatable | Independent confirmation across repositories, cost envelope, maintained adapters and clear support limits | Unknown |
| Expandable | Demonstrated adjacent demand, reusable standalone interface and funded ownership | Unproven |

Before expanding beyond review, require evidence of recurring unmet demand, a named owner, a bounded external input and output, an independent oracle, consent and cost limits, a reversible pilot and protected review outcomes on affected workloads. Prefer integrating an existing tool when sufficient. Stop if usage is incidental, review regresses or ongoing support lacks an owner. Prioritize test engineering or requirement clarification only when a demonstrated review gap calls for it.

## How adjacent work earns priority

Code Review remains first. Apply the expansion criteria above to one adjacent job at a time. For example, if reviewers repeatedly struggle to tell whether a test distinguishes a changed rule, first compare linking an existing QA example with asking QA to reconstruct it. Generating more tests earns investment only if it closes a measured gap. Keep diff-only review and review with approved intent as separate workloads.

Evaluate standalone use and user-directed composition separately. A team should be able to supply its own artifact, choose compatible steps, inspect the result and stop. Before investing in a workflow builder, show that people repeatedly need different sequences and that a simple handoff or editable template falls short. Account for adapter maintenance, human corrections and stale results in both comparisons. See [O07 and O08](ROADMAP.md#later).

Non-goals today include autonomous approval or publishing, replacing domain owners, requiring a full SDLC workflow, universal language parity, building a general workflow engine speculatively and optimizing for finding volume. Product maturity never grants release authority.
