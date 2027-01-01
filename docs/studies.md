# How to read ARW studies

Choose the kind of evidence you need. A workflow guide explains what to
run today. A study records what happened to a particular configuration,
sample and revision. A proposal describes a possible change.

## Choose an evidence source

| Question | Read first | Limit of the evidence |
| --- | --- | --- |
| What does this checkout support? | [User guides](README.md#choose-a-workflow), [architecture](architecture.md), [developer map](development.md#find-the-owner-of-a-behavior) | Verify the command or route at the revision you use. |
| What was verified for an earlier edition? | [Product evidence](product/README.md#shared-evidence-record), [capabilities](product/CAPABILITY_MAP.md) | The inventory has its own revision and test scope. Newer features may be absent. |
| Why prioritize an opportunity? | [Research index](research/INDEX.md), [opportunities](research/opportunities/backlog.md), [roadmap](product/ROADMAP.md) | A hypothesis may explain a problem without proving that the proposed remedy works. |
| Did a review change help? | [Evaluation method](evaluation.md), [quality audit](review-quality.md), [metric definitions](product/PRODUCT_METRICS.md) | Compare compatible cases with independent labels. State how failures and missing usage were handled. |
| Why did a particular run miss a defect? | [Saved evaluation diagnosis](eval-diagnostics.md), [review evidence](behavioral-impact.md) | A private run, pinned source or label may be absent from a public checkout. |

## Worked example from two PRs

The [December Reviewer study](reviewer-results.md) records two Appsmith
PRs. On #42390 all 16 file checks completed. On #21720 seven findings were
visible at timeout, while **0 of 233 files** had completed every required
check. Some earlier findings did not recur. Both final runs lacked usage
data for some calls.

A reader can verify that visible findings and completed file checks answer
different questions. These two PRs cannot establish the probability of a
timeout on another repository. They also cannot establish token savings
or equivalent defect detection. For an operational decision, follow the
[Reviewer handbook](reviewer-handbook.md). For an experiment, preserve
the [comparison method and limits](reviewer-results.md#how-we-compared-the-runs).

## Match the study to the decision

| Topic | Method and records | Check before reusing the result |
| --- | --- | --- |
| Reviewer profiles | [Experimental profiles](reviewer-experiments.md), [reliability plan](reviewer-reliability-plan.md), [Appsmith results](reviewer-results.md) | Separate default behavior from explicit study profiles. Preserve call limits and timeouts. |
| Repair strategies | [B7.4](reviewer-b74.md), [B7.5](reviewer-b75.md), [B7.5.1](reviewer-b751.md) | Check which fields and findings survived repair. Packet acceptance alone cannot establish correctness. |
| Context and tokens | [Lean benchmark](lean-benchmark.md), [context experiments](context-lab.md), [recorded data](context-lab-results.json) | Distinguish offline estimates from provider receipts. Include retries and missing calls. |
| Java business behavior | [Analysis levels](java-ast-analysis.md), [experiment results](java-execution-review.md) | Record JDK, scope and unresolved dependencies. A static path may never execute. |
| Developer feedback | [Feedback experiments](hypothesis-feedback.md), [local annotations](review-analysis.md#record-feedback) | Record who supplied the labels and which cases they saw. Independent evaluation requires a separate reference. |

## Record a reusable result

Keep one record for a defined question. Start with the fields below and
link each public conclusion to reproducible evidence. Keep private source,
credentials, run directories and raw event logs out of public notes.

| Field | Minimum detail |
| --- | --- |
| Decision | Who will use the result, and what observation would change the decision? |
| Revisions | ARW commit and tree, target base and head or snapshot, SPEC identity and approval state |
| Workload | PR, local diff, repository or Reviewer session, sample size, inclusion rules and matched pairs |
| Configuration | Executor, exact model and effort, settings, optional tools, time and call limits |
| Reference | Independent expected outcomes, how disputed labels were resolved and what remains unknown |
| Results | Numerator, denominator, missing cases, variation across independent changes, elapsed time and recorded cost |
| Limitations | Failures, excluded paths, retries, incomplete receipts and claims the experiment cannot support |
| Reproduction | Commands, required private inputs, offline checks and any separate authorization for live work |

For a new study, retain the prior result and date. Add a new observation
when the revision or method changes. Preserve failed experiments too.
The [product metrics](product/PRODUCT_METRICS.md) own definitions and
denominators. The [research contract](research/INDEX.md#research-contract)
describes evidence labels. [Experiment governance](autonomous-engineering.md)
covers controlled trials.

[Historical design notes](README.md#historical-research) · [Developer guide](development.md) · [Documentation](README.md)
