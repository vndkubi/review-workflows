# Product vision

ARW helps people decide whether software behaves as intended and what still needs checking. Today the unit of value is a review decision someone else can verify. In the long term ARW should support software engineering and software assurance from discovery through retirement.

## Review first

Give an author or reviewer one place to understand the change, affected people, business rules, credible failures and remaining uncertainty. Aim for high correctness, precision and recall together, meaningful coverage, traceable evidence, independent verification and an affordable path to a decision with one compatible lightweight model. [Measurements](PRODUCT_METRICS.md) determine progress.

Meet teams where they work. Cover pull requests, local diffs including staged and unstaged work where appropriate, and repository-wide questions in legacy and modern systems. Support multiple languages, frameworks, architectures and domains. A missing SPEC narrows claims about intent. It must never make SPEC analysis a prerequisite for code review. See [actual boundaries](CAPABILITY_MAP.md).

Design for one suitable model. The reference for practical comparisons is `gpt-6-luna`. Do not assume multiple models, a frontier model, embeddings, vector storage or a cloud service. A particular executor or external integration can still require credentials and connectivity. Frontier equivalence remains unevaluated.

## Independent capabilities

A team should be able to bring an external artifact, run one capability, inspect its evidence and stop. It should also be able to compose compatible capabilities into custom workflows. Example target paths follow.

- A maintainer supplies a revision and asks for a scope preview.
- An author supplies a change and optional acceptance criteria, then exports review evidence to a QA team.
- QA brings its own approved criteria and observations without running discovery in ARW.

The [capability map](CAPABILITY_MAP.md) distinguishes these goals from today's interfaces. Preserve origin, revision, permissions, gaps and human decisions across every handoff.

## Horizon

Explore discovery and product engineering, requirements engineering, business analysis, software architecture, UI/UX design, implementation, code review, test engineering, test data, user acceptance testing, release engineering, operations, maintenance, modernization, retirement and custom workflows. Each expansion must earn its place through the [strategy](PRODUCT_STRATEGY.md). A lifecycle map creates options, never a simultaneous delivery commitment.
