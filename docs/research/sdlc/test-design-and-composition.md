# PI-12 · Can one example support several independent testing tasks?

2026-12-28 · OBSERVATION on a local fixture, PROPOSAL for [O07 and O08](../../product/ROADMAP.md#later). Demand, savings and real-project effectiveness are UNKNOWN. [Capability status](../../product/CAPABILITY_MAP.md#evidence-and-limits) and [expansion criteria](../../product/PRODUCT_STRATEGY.md#maturity-and-expansion) govern interpretation.

## Decision

Keep Code Review first. Investigate whether a reviewer and QA can reuse one independently approved example to distinguish correct behavior from a plausible regression. Prefer a direct handoff if it solves the job. Consider a shared, versioned scenario only if multiple consumers need information that the handoff loses.

## What the current code establishes

Local checkout at `da8bce5`, with unrelated working changes. The [fixture](../../../test/spec.test.js#L12) and [scenario derivation](../../../src/lib/spec.js#L494) matched HEAD. The default [lightweight setting](../../../src/lib/settings.js#L110) does not request a formal table. In formal mode the code enumerates combinations for gap analysis, rejects features above 100,000 combinations and selects exhaustive scenario rows through 64 combinations. Above that threshold it uses pairwise selection with rule and targeted interaction checks. Boundary examples can add rows. Selected rows alone do not establish exhaustive execution.

1. Run `node scripts/test.js test/spec.test.js test/spec-freshness-and-handoff.test.js`. Observed 11 passed, 0 failed, 0 skipped. High confidence for those assertions only.
2. Call `buildSpec` with the ACME-7 discount fixture. Two membership classes and four total classes produce eight combinations and nine scenarios including the additional boundary example. Five rows match rules. Four have unspecified results, compressed into two questions about negative and missing totals.
3. Repeat with a fresh fixture and reverse only `model.features[0].variables[0].classes` before the call. Compare rows by membership and total. At 1,000,000 VND, S3 changed from member at 10% to non-member at 0%. The member case moved to S7. The [counter](../../../src/lib/spec.js#L508) assigns IDs in enumeration order. High confidence in the fixture result. No incorrect production handoff was observed.

**Implication.** Keep display IDs local to their snapshot. For cross-version links, retain the source revision, rule references, input values, expected outcome and its authority. Reordering must preserve meaning. A changed rule or ambiguous match requires revalidation before carrying evidence forward. A label alone cannot establish identity.

## Choices a user should be able to combine

These dimensions answer different questions. A decision table can drive a manually executed acceptance test or a parameterized unit test. A Gherkin file can remain a discussion artifact.

| Choice | Examples | Information needed |
| --- | --- | --- |
| Level | Unit, component integration, system, system integration, acceptance | Component or system boundary |
| Technique | Equivalence partitions, boundary values, decision tables, state transitions, pairwise combinations | Classes, constraints, transitions and coverage criterion |
| Objective | Regression, business correctness, compatibility, accessibility, performance | Observable success criteria and environment |
| Target | Function, API, database, UI, business journey | Interface or interaction contract |
| Representation | Manual steps, spreadsheet, Gherkin, structured data, test code | Consumer, supported fields and conversion losses |
| Execution | Manual, automated, mixed, preparation only | Permissions, runner, fixtures and evidence of actual execution |

Other research options include exploratory charters for uncertain behavior, property-based tests for invariants, contract tests across services and characterization tests for legacy behavior. Existing behavior is an observation until a domain owner confirms the intended rule.

## Worked handoff

The fixture confirms a 10% discount for members spending at least 1,000,000 VND. The zero rate below the threshold is inferred. Ask the owner before treating 999,999 → 0% as an acceptance assertion. A missing total remains an open question. Do not turn it into a rejection rule by default.

| User-selected output | Reuse | Additional evidence needed |
| --- | --- | --- |
| Manual case or UAT checklist | Member, 1,000,000 VND, 10% | Account setup, steps and a visible discount rate. A final payable amount also needs tax and fee rules |
| Gherkin | Given a member, when a qualifying order is priced, then the rate is 10% | Bind steps to executable code before reporting a run |
| Unit test | Supply membership, total and expected rate as parameters | Callable interface, units and assertion. A change from greater-than-or-equal to strictly greater-than should fail at the threshold |
| Integration test | Reuse the qualifying order | A contract for membership lookup, data setup, real dependency boundary and observable result |
| Review of existing tests | Trace the threshold to an assertion | Check whether the assertion detects the changed comparison. A test name or linked file is insufficient |

One input can branch into manual and Gherkin outputs. A developer can instead start with an external example and request only a unit test plan. Combine results only when their scope and revisions agree. Preserve separate states for proposed, approved, generated, executed and blocked work. Editing an exported spreadsheet must not silently replace approved intent.

## Evidence and alternatives

| Source | What it supports | Limit for ARW |
| --- | --- | --- |
| [ISTQB CTFL v4.0.1, chapters 2 and 4](https://istqb.org/wp-content/uploads/2024/11/ISTQB_CTFL_Syllabus_v4.0.1.pdf#page=41) | Test levels and techniques differ. Decision coverage counts exercised feasible columns | Count generated examples and actual executions separately |
| [NIST combinatorial testing](https://csrc.nist.gov/projects/automated-combinatorial-testing-for-software) | Interaction coverage provides a way to bound combinations | Pair coverage cannot establish every higher-order interaction |
| [Gherkin reference](https://cucumber.io/docs/gherkin/reference/) and [step definitions](https://cucumber.io/docs/cucumber/step-definitions/) | Scenario outlines share examples and steps bind to code | Gherkin alone does not establish approval or execution |
| [JUnit parameterized tests](https://docs.junit.org/current/writing-tests/parameterized-classes-and-tests.html) and [Playwright parameterization](https://playwright.dev/docs/test-parameterize) | Existing runners can reuse data at different boundaries | Assertions and fixtures still depend on the project |
| [Testcontainers database support](https://java.testcontainers.org/modules/databases/) | A real database can start in a known state | Requires suitable infrastructure and adds startup cost |

For a team already maintaining executable Gherkin, reuse its files first. For a manual QA team, a spreadsheet may suffice. A shared model adds migration, conflict resolution and adapter maintenance. If tried, preserve unsupported fields or report losses explicitly. Compare editable templates with manual handoff before considering a graphical workflow editor.

## Proposed checks, not run

- **X07.** Match manual preparation and a template on the same external criterion. QA independently labels a compliant example, a regression and an unresolved case before seeing outputs. Count incorrect assertions, missed distinctions and time including corrections. Use M02 and M09 only for the downstream reviewer task. Stop on invented authority or a missed critical distinction.
- **X08.** Compare today's handoff with two user-selected branches on paper. Start without an ARW run, skip an intermediate step, reorder rows, change a rule and block one dependency. Measure unaided completion (M10), lost fields, stale links and rework. Stop on stale reuse, hidden prerequisites, lost permissions or isolated demand. Revert to the original handoff.
- **If demand recurs.** Separate approved-intent and diff-only cohorts. Compare existing tools before generating code. Measure reviewed assertions, compile and execution outcomes, correction time, total cost including retries and review regressions on held-out tasks. Keep missing evidence visible. No budget, latency target, runner access or release is granted by this note.
