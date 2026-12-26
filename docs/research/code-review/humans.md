# PI-03 · What changes a reviewer’s ability to find consequential defects?

2026-12-26 · SUPPORTED for specific external observations. H1 and H2 remain proposals. ARW already provides caller checks, grouped findings and coverage (R08–12). See [observed UI](../ux/reviewer.md).

## Empirical evidence with boundaries

| Source, access | Reported observation | Rival explanation or limit |
| --- | --- | --- |
| [Bacchelli and Bird](https://www.microsoft.com/en-us/research/publication/expectations-outcomes-and-challenges-of-modern-code-review/), abstract | Microsoft observations, interviews, surveys and hundreds of comments highlight change understanding and knowledge transfer | Organizational context. A useful explanation may never produce a defect |
| [Bosu et al.](https://www.microsoft.com/en-us/research/publication/characteristics-of-useful-code-reviews-an-empirical-study-at-microsoft/), abstract | 1.5 million comments in five projects. Useful comment proportion fell with file count | Size can proxy complexity. Author usefulness does not adjudicate correctness |
| [First Come First Served](https://arxiv.org/abs/2208.04259), abstract | 219,476 PRs across 138 Java projects. Earlier files attracted more comments. In 106 participants one seeded defect had 64% lower detection odds when last, the other showed no effect | Odds are not probability. One result does not isolate fatigue or imply universal ordering |
| [Breaking the Alphabet](https://arxiv.org/abs/2609.04207), preprint abstract | 1,355 professionals in 182 projects. 57.6% reported switching, disrupted reasoning and fatigue. 63.9% worried about missed bugs | Self-reported experience, no measured miss probability |
| [Change decomposition](https://arxiv.org/abs/1805.10978), abstract | 28 developers. Logical splitting reduced false positives and increased context seeking, without demonstrated improvement in detection or rationale comprehension | Small mixed study. Splitting can shift costs to readers |
| [Test-Driven Code Review](https://pure.tudelft.nl/ws/files/51391076/icse2019.pdf), abstract and introduction | Over 150 reviews. Tests first exposed more test defects, similar production defect detection and fewer production maintainability issues | Participant counts differ between sections. Do not prescribe a single ordering |
| [Yu et al.](https://rebels.cs.uwaterloo.ca/papers/emse2024_yu.pdf), RQ2 and tables 8b–9 | 48 eligible of 161 registered, five Java changesets. Mean effectiveness 0.30 with risk analytics vs 0.12 control. Time benefit not established | Selection, one-sided analysis and historical risk cues differ from ARW gaps |
| [CG-Diff](https://arxiv.org/abs/2609.32057), preprint abstract | In roughly 40% of sampled PRs more than half the changed functions were connected. Graph navigation helped orientation, but repeated nodes, imports and globals posed problems | Orientation is not proof of defect detection. Keep file access and unconnected edits |

## From comments to an accountable decision

For each candidate distinguish wrong behavior, missing requirement, incorrect consumer assumption, regression, inadequate test, architectural deviation and maintainability concern. Record cause, trigger, revision, affected party and remedy. Include clean changes and old debt. Count a missed expected defect even if no one commented. Distinguish an unsupported allegation from a proved false claim. Use the [quality model](../../product/QUALITY_MODEL.md) for applicability and M01–08 for counting.

- **Author and reviewer.** The author supplies intent, the reviewer can cite a counterexample, and a domain owner can settle a disputed rule. Retain each event. Editorial rejection is not a negative label.
- **Re-review.** Preserve old discussion, compare new scope and verify that the revised path addresses the trigger. A moved line or absent match cannot close a defect. Test with rename, reverted fix, newly changed dependency and identical patch under a different base. R15 pairing restrictions remain in force.
- **Large or cross-repository review.** Prioritize a downstream consequence while preserving the complete file list. Unsupported graph edges, globals and unindexed clients remain visible. Repository-wide sampling must report excluded ranges and avoid attributing historical defects to the latest PR.
- **Controls.** For approved engineering controls use the supplied control ID, owner, version, relevant evidence and unresolved limitations. A generic checklist does not certify conformance.

X01 should vary one distinguishing example and keep context length comparable. X02 should counterbalance order, familiarity and task difficulty. Stratify by defect class, include non-completers and score case-level decisions before time. Low-cost initial task design needs no inference. Independent owner adjudication is the main recurring expense. Revisit if controlled studies of actual ARW roles contradict these proxies.
