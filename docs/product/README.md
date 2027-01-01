# ARW Product Foundation

Edition 1 · 2026-12-26 · source snapshot `da8bce5dcdbe1e4cd04c70115c47ba342044481e`

ARW helps authors and reviewers decide what a change does, what could go wrong and what still needs proof. Start with review quality, reviewer experience and bounded new review features. One lightweight model is the design baseline. A human owns the review decision.

**Using a newer checkout?** The evidence below belongs to the named revision.
For available commands, start with [current user workflows](../README.md#choose-a-workflow)
and [the code map](../development.md#find-the-owner-of-a-behavior). For example,
[stage checks](../stage-check.md) and [business discovery](../business-discovery.md)
have their own guides. An omission from this edition cannot establish that a
capability is unavailable in a later build.

## Read only what changes your decision

For studies in this edition, counterexamples, archived experiment reconciliation and proposed MVPs, use the [Product Intelligence research index](../research/INDEX.md).

| Task | Canonical owner | Follow-up |
| --- | --- | --- |
| Understand purpose and horizon | [Vision](PRODUCT_VISION.md) | [Strategy and maturity](PRODUCT_STRATEGY.md) |
| Choose a user and job | [Personas](USER_PERSONAS.md) | [UX and research](UX_PRINCIPLES.md) |
| Decide what to build or stop | [Roadmap](ROADMAP.md) | [Design trade-offs](PRODUCT_PRINCIPLES.md) |
| Check availability or compose steps | [Capability map](CAPABILITY_MAP.md) | [Architecture](../architecture.md) and [operator guides](../README.md) |
| Define proof for a claim | [Quality model](QUALITY_MODEL.md) | [Metrics and comparison rules](PRODUCT_METRICS.md) |

For a new session, read [working agreements](../../AGENTS.md), then follow one row. Example: for an unstaged-only request, look up R03–R04, identify P01, check O03 and its decision criterion before proposing a new flag. For a disputed refund, start with Q02 and Q03, inspect the approved source and report an open question if the rule is absent.

## Shared evidence record

All root-relative locators and test stems in this directory refer to the snapshot above unless explicitly marked otherwise. Resolve with `git show <revision>:<path>`. E identifiers describe evidence, R identifiers describe capabilities. See the map for individual source and test pairs.

| ID | Action and raw evidence | Supported conclusion and limit |
| --- | --- | --- |
| E1 | Inspected [CLI](../../src/cli/arw.js), [settings](../../src/lib/settings.js), [architecture](../architecture.md), [review guide](../review.md) and runtime branches | High confidence in exposed modes and defaults. Active overrides and provider availability unknown |
| E2 | Node v22.23.4 on Windows, selected offline suite below, 137 passed, 0 failed, 0 skipped | High for exercised assertions. Includes fixtures and scripted executors. No live inference, full-suite, browser or user study claim |
| E3 | [Historical Reviewer report](../reviewer-results.md), Appsmith #42390 and #21720, 16/16 file checks versus 0/233 files complete with seven visible findings at timeout | Source-reported, medium for historical symptom. Different workloads, no estimate of current rate or user confusion |
| E4 | [Driver states](../../src/lib/driver.js), [schema](../../config/schemas/review.schema.json), [checklist](../../config/policies/checklist.md), [severity](../../config/policies/severity-rubric.md) and [gate code](../../src/lib/runs.js) | High for contract distinctions. A valid packet cannot establish business truth |
| E5 | [Bacchelli and Bird, ICSE 2013](https://www.microsoft.com/en-us/research/publication/expectations-outcomes-and-challenges-of-modern-code-review/), observations, interviews, surveys and comment analysis at Microsoft | Understanding changes and transferring knowledge are plausible jobs. Transfer to ARW users remains a hypothesis |
| E6 | [WCAG 2.2](https://www.w3.org/TR/WCAG22/), especially 1.4, 2.1, 2.4, 3.3 and 4.1 | External design reference. No conformance assessment |

Reproduce E2 from the root in PowerShell. Record the new revision and environment separately.

```powershell
$cases = 'local-review repository-review repository-source github-base pr-intent spec-freshness-and-handoff gate-invalid evidence-integrity validate-quote impact-checks polyglot-impact web-reader web-reviewer-compare eval-matcher-controls p3c-offline-check payment-data viewpoint-checks reviewer-session docs'.Split(' ')
$files = $cases | ForEach-Object { "test/$_.test.js" }
node scripts/test.js @files
```

## Conflicts and authority

- CLI help says the runtime never approves. [Ticket policy](../../src/lib/ticket-pipeline.js) lines 396–404 allows explicit opt-in approval of eligible clean SPECs, excluding PR-author intent. REVIEW stays human.

- CLI wording about intent says “never the diff”. [Intent extraction](../../src/lib/pr-intent.js) lines 64–119 can read added prose and test names when supplied a patch. Treat these as author statements, never independent behavioral proof. Check the actual inputs.
- [Architecture](../architecture.md) describes an optional synthesis wave. Settings default to skipping it. The [test wrapper](../../scripts/test.js) can enable it in fixtures. Check receipts before asserting a wave ran.
- [Watch](../../src/lib/watch.js) supports opt-in automation. The product workflow here assumes the person selects and starts each review. Available automation never implies permission to run it.
- Product design describes independent inputs. Current internal stages may depend on frozen ARW state. Never infer an import API from a diagram. Product vocabulary does not override runtime states.
- The local Engineering Charter v2 and its linked policies were consulted where available. Local experiment files and controller edits are outside the pinned public baseline. Never infer release readiness from an old controller guide, a simulation, a checkpoint or this directory. For experiments read the active approved policy first. If unavailable or conflicting, leave release eligibility unresolved.

## Maintaining this edition

Update the owning page with the change, retain stable IDs and cite the new source revision, test scope and counterexample. Supersede dated observations explicitly. Keep private run data outside Git. Recheck links, claims and policy before relying on a newer checkout. These pages guide product decisions and introduce no worker instructions, executable dependencies or approvals.
