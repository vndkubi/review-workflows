# ARW Product Intelligence

Edition 1 · research date 2026-12-26 · ARW source `da8bce5dcdbe1e4cd04c70115c47ba342044481e`. Read [Product Foundation](../product/README.md) for product direction. This collection owns research evidence, rejected explanations and open questions. It grants no execution or release authority.

For current operations, use the [user guides](../README.md). To reuse a result, [check its workload and limits](../studies.md) against your checkout before citing it. This edition preserves the research questions and evidence available on the date above.

**Decision in this edition.** Investigate a reproducible code citation mismatch before spending on new prompts. Test existing navigation with humans before adding coverage UI. Require an independent rule and caller example before retrying business-context enrichment.

## Read one branch first

| Question | Topic and evidence level | Decision link |
| --- | --- | --- |
| What did we expect before looking outside? | [PI-00 · Independent priors](opportunities/priors.md), HYPOTHESIS | H1–H7, retain original order |
| Should we expand beyond review? | [PI-01 · Lifecycle sources](sdlc/scope.md), SUPPORTED framework | X01 X07 X08 |
| Can QA and developers reuse an example across independent steps? | [PI-12 · Test design and composition](sdlc/test-design-and-composition.md), fixture OBSERVATION and proposed studies | O07 O08 X07 X08 |
| Build, integrate or defer? | [PI-02 · Product journeys](competitive-analysis/products.md), vendor references and source inspection | O02 O04 O15 |
| Do smaller or reordered reviews help? | [PI-03 · Human studies](code-review/humans.md), mixed evidence | X01 X02 |
| Why did the first 92 loops yield no KEEP? | [PI-04 · Archive reconciliation](software-assurance/history.md), OBSERVATION and reproducible audit | L44 L87 L90 L92 and later counterevidence |
| Can a quote be valid but point to the wrong object? | [PI-05 · Current source probes](software-assurance/evidence.md), EXPERIMENTALLY_VERIFIED in sample | O13 O14 |
| Is another banner necessary? | [PI-06 · Chrome walkthrough](ux/reviewer.md), AI OBSERVATION | X02 |
| Which context earns its cost? | [PI-07 · Retrieval and selection](context-engineering/selection.md), SUPPORTED mechanisms | X04 X05 X17 |
| How do we evaluate one lightweight model? | [PI-08 · Evaluation](lightweight-models/evaluation.md), PROPOSAL | All live candidates |
| What should vary by project? | [PI-09 · Adaptive profiles](architecture/profiles.md), tested hints and proposed matrix | X04 X15 |
| What should ship first if verified? | [PI-10 · Backlog and falsifiers](opportunities/backlog.md), PROPOSAL | [Roadmap](../product/ROADMAP.md) |

## Research contract

A topic inherits this date, revision and method unless overridden. Primary URLs and source paths live beside the claim. R, Q, P, M and O/X identifiers resolve through the [foundation](../product/README.md). L followed by a loop number refers to a private archive entry. L0–L4 when rating an effect denote opinion, supported mechanism, outside intervention, internal comparison and direct controlled comparison respectively. Evidence strength never indicates the direction of an effect.

1. Read product decisions, local engineering policies, source and negative results. Limit the main historical count to L01–92 and clearly identify later material. The active checkout contained pre-existing controller changes. No inference, external repository execution or baseline promotion.
2. Preserve priors before comparing external solutions. Three independent, read-only research branches covered standards, products and human studies, with 8, 11 and 8 web rounds respectively. The coordinating pass covered local data, source probes, browser observation, context research and counterexamples. This is a targeted review, not a systematic literature search.
3. Prefer publisher records, original studies, source code and independently checkable fixtures. Separate vendor documentation from exercised behavior, abstracts from full-text sections and historical reports from new measurements. Contradiction is a reason to narrow a claim.
4. Rank by consequential user harm, strength and frequency of observation, feasibility, reversibility, cost to verify and likely release path. Unknown frequency remains unknown. No weighted score. All proposed costs are qualitative engineering estimates. No spending authorized.

### Knowledge labels

| Label | Meaning |
| --- | --- |
| FACT | Directly inspectable statement with version and locator |
| OBSERVATION | Bounded sample, historical result or AI walkthrough |
| HYPOTHESIS | Falsifiable explanation or predicted effect |
| PROPOSAL | Candidate action without approval |
| SUPPORTED | Relevant evidence supports a mechanism within stated limits |
| EXPERIMENTALLY_VERIFIED | Reproduced under stated controls only |
| REFUTED | Defined prediction contradicted in the tested scope |
| SUPERSEDED | New evidence replaces a prior recommendation. Keep the old rationale |
| UNKNOWN | Insufficient authority, missing outcomes or unresolved disagreement |

These labels do not replace job states, capability statuses or release decisions. A failed implementation does not by itself refute user demand.

## Reusable local evidence

- [Architecture](../architecture.md), [assurance](../assurance.md), [evidence repair](../evidence-repair.md), [evaluation](../evaluation.md), [reviewer experiments](../reviewer-experiments.md), [historical results](../reviewer-results.md) and [context lab](../context-lab.md) remain canonical for their mechanisms. The product evidence register E1–E6 remains historical.
- Additional working-copy studies inspected where available included the optimization summary, behavioral review results and repository review benchmarks. The last reports two historical continued attempts on 115 eligible files, with 76 and 68 complete and neither scoring any of five reference cases. This is source-reported, not independently rescored. Do not pool repository and PR metrics or publish raw artifacts.
- New focused check on Windows, Node 22.23.4. The command below returned 26 passed, 0 failed, 0 skipped. This is a separate sample overlapping earlier foundation tests. Do not add the counts.

```powershell
node scripts/test.js test/repo-profile.test.js test/index-cache.test.js test/viewpoint-checks.test.js test/validate-quote.test.js test/web-reviewer-compare.test.js test/docs.test.js
```

## Reuse across sessions

Start with the unresolved decision, inspect the cited source at the stated revision and check for a changed adapter, contract, UI or policy. Record a new dated observation with sample, control, outcome, excluded cases and disconfirming evidence. Update only the owning product claim when warranted. Keep original priors, failed cases and unrelated user edits intact. If the local archive is absent, report historical evidence as unavailable for replication. Do not copy private data into public documentation. Vendor and standards links need revalidation before procurement or conformance claims. No personal skill or additional runtime dependency is required to use this knowledge base.
