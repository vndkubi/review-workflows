# PI-06 · Can readers distinguish a failed run from a blocking finding?

2026-12-26 · OBSERVATION by AI in a real Chrome tab. One synthetic standard review, zero participants. H2, X02 and O02. No claim about Reviewer mode, task time, user preference or WCAG conformance.

## What happened

Started the isolated [demo](../../../src/lib/demo.js) with `node src/cli/arw.js demo --port 18964 --no-open`. Opened its generated billing-service review. The page explicitly disabled model runs, publication and approval. Captured loading state, accessible tree, visible element coordinates and narrow screenshots. Restored viewport, closed the temporary tab and stopped the server.

| Observation | Desktop 1920 × 945 | Narrow 390 × 844 |
| --- | --- | --- |
| Top of Inspect first blocker | y 385 | y 535 |
| Top of inline source link in Summary | y 745 | y 1070 |
| Top of What this PR does | y 894 | y 1266 |
| Top of Who else is affected | y 1219 | y 1758 |

These are CSS top coordinates on this fixture, not reading times. Shorter titles, browser fonts, the demo banner or a production layout could alter them. The first screen already separated changes requested, no decision, failed execution, incomplete coverage, one gap and three passed unit jobs. The narrow view also showed the first failed step as Validate with a Diagnostics hint. The primary button immediately below referred to a blocker.

The local historical study docs/optimization/02-PERFORMANCE-BASELINE.md reported a first receipt with a retained finding after 461.646 s and 792.262 s on two different Appsmith runs. Those are backend proxies. Neither reports when a person saw relevant evidence. Keep request-to-render, render-to-relevant-evidence and evidence-to-decision clocks separate. No timing from that study is transferred to this demo.

Pressing Enter on that button focused the expanded P2 finding summary with a visible focus outline. The screen showed scenario, impact, a source link to billing.js lines 3–6 and uncertainty about execution and intent. The [action implementation](../../../src/web/public/app.js) lines 979–987 distinguishes a failed step and a blocking finding. [Finding reader](../../../src/web/public/finding-reader.js) near line 150 exposes uncertainty. The demo showed one open, one withdrawn and two duplicate records. An unmatched search returned a 0 of 1 status. Clearing it restored the result.

**Counterevidence to the initial design.** Simply adding a coverage banner duplicates existing information here. A reader may already understand both actions. A testable risk is that someone trying to diagnose validation selects the more prominent finding action. Repetition may aid scanning or merely displace context. Do not remove the no-decision state to save space.

## Tasks for human confirmation

| Role and situation | Ask without hints | Independent scoring |
| --- | --- | --- |
| Self-review before push | Identify what will be included in mixed edits | Compare path and blob set to Git |
| Author facing many comments | Identify independent causes and one rebuttal | Compare to adjudicated clusters and source |
| Busy reviewer | Find the failed validation, then the consequential finding | Score destinations separately, count wrong first choices |
| Unfamiliar reviewer or legacy newcomer | Explain the changed behavior and missing evidence | Check against source and explicit unknowns |
| Lead reviewing a large PR | Name unresolved ranges after filtering | Reconcile with locked plan. Use E3 as historical motivation only |
| QA or analyst | Decide whether an inferred rule has been approved | Inspect versioned owner record |
| Small screen and keyboard users | Open evidence, return, clear filters and reach diagnostics | Check focus, position, no trap and unobscured actions |

Compare current copy against explicit destinations on matched complete, failed, empty, stale and large data. Randomize equivalent task order and include a no-finding control. Time from stable presentation to first correct explanation and first relevant source separately. Record M10–13, errors, assistance and abandoned tasks. Obtain consent. Separate exploratory AI notes from automated checks and participant evidence.

Use [WCAG 2.2](https://www.w3.org/TR/WCAG22/) 1.4.10, 2.1.1, 2.4.7, 2.4.11 and 4.1.3 for reflow, keyboard, focus and status checks. Full tab order, screen reader, 320 CSS pixel reflow, contrast, large-set behavior, retry recovery and human timing were NOT_RUN. Single Enter activation is not a keyboard audit. Copy-only prototype cost is small, recruitment and accessibility evaluation remain necessary. No Luna call needed to test navigation. Repeat after layout, localization, routing or data-scale changes.
