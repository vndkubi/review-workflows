# Capability map

Use the [edition and E1–E6](README.md) for revision and evidence. IDs persist across renames. Priority letters refer to [strategy](PRODUCT_STRATEGY.md), P IDs to [personas](USER_PERSONAS.md). This inventory groups user outcomes, not every internal flag.

**IMPLEMENTED_VERIFIED** means E2 or a linked research test exercised the stated boundary. **IMPLEMENTED_UNVERIFIED** means source located, relevant behavior not exercised here. **PARTIAL** identifies a usable subset. **EXPERIMENTAL** identifies an opt-in study path even if tested. **PLANNED** means a proposed direction without a delivery promise. **MISSING** requires a bounded negative check. **UNKNOWN** lacks enough evidence either way.

## Contracts

Read both tables by ID. Inputs after + are optional. D = deterministic, H = hybrid, A = AI, U = human, X = external integration. H and A use one compatible model unless qualified. D, U and X require no model by themselves. Dependencies are current prerequisites or proposed interfaces for future rows. Related IDs are navigation, never implicit prerequisites.

| ID and name | Value for persona | Required + optional → output | Dependencies and mode | Evidence required | Related / area |
| --- | --- | --- | --- | --- | --- |
| R01 Offline preflight | P01 spot leads cheaply | Git range or index + format → leads and gaps | Git, D | Blob IDs and scope | R03 F |
| R02 PR review | P04 P05 assess change | PR + ticket or intent → validated report | Git, PR metadata, executor, H X | Base/head, plan, packets and receipts | R06 R09 A |
| R03 Local review | P01 P04 inspect exact edits | Checkout + base, mode or head → snapshot and report | Git D, review H | Snapshot tree and diff | R01 R04 C |
| R04 Unstaged-only selector | P01 isolate work outside index | Index and tracked worktree → isolated delta | Git, proposed D | Index and file identities | R03 C |
| R05 Repository review | P12 P13 bound inherited risk | Committed tree + excludes or limits → preview or findings and gaps | Git, D preview, H review | Scope digest, ranges, receipts | R08 C |
| R06 PR intent | P04 P09 expose assumptions | PR metadata + linked text or author notes → provisional intent | PR access X, D extraction, H derivation | Attributed author text and confirmation | R02 R07 A |
| R07 Ticket and SPEC | P09 P10 clarify expectations | Ticket text + notes → items, SPEC and gaps | Ticket pipeline H, gate U | Quotes, freshness and approval state | R13 A |
| R08 Caller impact | P03 P07 trace consequences | Changed declarations and index + related refs → caller obligations | Adapter and Git, D | Resolved edge, caller location and revision | R09 D |
| R09 Viewpoint planning | P05 bound required work | Units and changes + policy settings → assigned checks | Checklist D | IDs, applicability, omissions | R10 A |
| R10 Evidence validation | P05 verify provenance | Frozen sources and packets → validation and gaps | Runtime D | Digest, exact quotes, source identity | R11 F |
| R11 Human decision | P05 P06 retain control | Run and decision + reason → bound gate | Artifact hashes D U | Current validation and decision identity | R14 B |
| R12 Reviewer session | P05 inspect one PR under limits | PR and grant + study → local decision material | Session store H U | Receipts, target freshness and gaps | R15 B |
| R13 Implementation handoff | P03 P09 transfer rules | Ticket and items + SPEC → read-only brief | Ticket artifacts D | Input revisions and approval | R07 D |
| R14 Pending publication | P12 prepare comments | Standard PR result + dry run → draft or preview | GitHub X D | Review identity and publish checks | R11 B |
| R15 Review comparison | P05 compare attempts | Two compatible sessions → pairs and gaps | Dashboard data D | Snapshot identity and match basis | R12 B |
| R16 Feedback | P04 challenge findings | Run, finding and reason + label → disposition | Stored result U D | Finding identity and rationale | R17 B |
| R17 Evaluation scoring | P06 compare outcomes | Case, labels and result + prices → scores | Matcher D | Independent labels and run identity | R10 E |
| R18 Behavior observations | P08 compare execution | Bound observation bundle + trust configuration → recorded comparison | External producer X D | Trusted origin, revision pair and conditions | R08 D |
| R19 Sensitive data handling | P12 limit exposure | Source and transport context → restricted representation | Runtime D | Masking and restriction checks | R05 F |
| R20 Dashboard reading | P05 navigate runs | Run selection + filters → details | Server and local store D | Run identity and freshness | R15 B |
| R21 External test design | P08 derive test cases | Approved rule + examples → test scenarios | Proposed artifact adapter H U | Independent expected outcomes | R07 later |
| R22 Workflow composition | P06 choose steps | External artifacts and selected contracts + routing → linked results | Proposed adapters D U | Provenance and consent at each boundary | R21 later |
| R23 Lifecycle services | P07 P10 plan adjacent work | Domain brief + observations → decision artifact | Domain owner U, optional A | Accepted domain oracle | R22 later |
| R24 Code explorer | P07 P13 trace flow | Repo and SHA or PR + symbol → selected graph view | Index D | Revision and edge basis | R08 D |
| R25 Evidence inspection | P05 audit a claim | Review + finding → trace or gaps | Artifact graph D | Bound IDs and references | R10 B |
| R26 Related repositories | P03 check downstream use | Repo mapping + refs → pinned related sources | Git D | Role and resolved SHA | R08 D |
| R27 Reports and briefs | P04 P05 share conclusions | Review artifacts + questions → rendered summary | Local records D | Validated result and gaps | R20 B |
| R28 Retrospective | P06 diagnose wasted work | Run history + window → patterns | Local logs D | Attempt inventory | R17 E |
| R29 Checklist learning | P06 curate team checks | Dispositions + category → proposal or accepted item | Local history D U | Decision references and explicit acceptance | R09 F |
| R30 Setup and onboarding | P01 P12 establish context | Host or checkout + owner answers → checks or profile | Git, optional approved host tools D U | Probe results and permissions | R01 F |
| R31 Watch and notify | P12 monitor selected repositories | Explicit watch settings + webhook → review jobs or notifications | PR service X, review H | Authorized scope and event identity | R02 F |
| R32 Retention | P06 reclaim disk | Stored runs + age and apply option → preview or cleanup | Local store D U | Selected paths and retention authority | R20 F |
| R33 Repository profile | P07 P13 identify relevant project context | Git tree + optional tool probes → language, build, contract and archetype hints | Git D | Revision, detected paths and hint provenance | R08 R09 R30 D |

## Evidence and limits

Source names expand to `src/lib/<name>.js` unless a root path is given. Test names in the last column expand to `test/<name>.test.js` in E2 or the [research check](../research/INDEX.md) for R33. A dash means no corresponding test claimed. Source alone establishes only the inspected code path.

| ID | Status | Locator and limit | E2 test |
| --- | --- | --- | --- |
| R01 | IMPLEMENTED_VERIFIED | offline-check captureSnapshot, branch or index leads only | p3c-offline-check |
| R02 | IMPLEMENTED_VERIFIED | pr-review runReview and planPhase, github merged base. Fixture orchestration only, no live quality inference | github-base, pr-intent |
| R03 | IMPLEMENTED_VERIFIED | local-review prepareLocal. Tested branch, staged index and worktree snapshots. Worktree includes both tracked edit types, excludes untracked. Explicit head is exposed but not separately tested. Local publish is preview-only | local-review |
| R04 | MISSING | local-review MODES line 14 and src/cli/arw.js review interface enumerate no isolated unstaged mode. Limited to built-in selector | local-review |
| R05 | IMPLEMENTED_VERIFIED | repository-source and repository-review reviewRepository. One committed revision, restricted and unfinished ranges remain gaps | repository-source, repository-review |
| R06 | IMPLEMENTED_VERIFIED | pr-intent prIntentEvidence, settings ARW_PR_INTENT, pr-review lines 628–646. Default review can use unconfirmed intent, confirm can wait, off or `--no-pr-intent` allows bypass without ticket | pr-intent |
| R07 | IMPLEMENTED_VERIFIED | ticket-pipeline and spec, settings ARW_AUTO_APPROVE_SPEC. Tested stale input and strict missing dimensions, no domain oracle | spec-freshness-and-handoff |
| R08 | PARTIAL | impact-checks assignImpacts and polyglot-index. Java and selected TypeScript, Go, Kotlin, Swift and Rust fixtures do not establish framework or dynamic dispatch completeness | impact-checks, polyglot-impact |
| R09 | IMPLEMENTED_VERIFIED | viewpoint-checks selectChecks and maxChecks. Assignment varies by unit, explicit caps can omit work | viewpoint-checks |
| R10 | PARTIAL | validate makeSources and validateEvidence, freeze verifyContext and driver STATUS. Existing quote checks pass exercised fixtures, but [PI-05](../research/software-assurance/evidence.md) reproduced acceptance of tree listings as code at helper level. Full packet impact unknown | validate-quote, evidence-integrity, repository-review |
| R11 | IMPLEMENTED_VERIFIED | runs recordGate. Invalid or incomplete review cannot be approved. Opt-in clean SPEC policy does not approve REVIEW | gate-invalid |
| R12 | EXPERIMENTAL | reviewer-session and src/cli/arw.js --reviewer. Manual single PR, local decision, no publishing | reviewer-session |
| R13 | IMPLEMENTED_VERIFIED | implementation-handoff buildHandoff. Emission tested, no authorization to edit code | spec-freshness-and-handoff |
| R14 | IMPLEMENTED_UNVERIFIED | publish lines 1–6. Pending review requires separate submission, external path not exercised | — |
| R15 | IMPLEMENTED_VERIFIED | src/web/reviewer-compare.js compare. Ambiguous or mismatched snapshots stay unpaired, rendering untested | web-reviewer-compare |
| R16 | IMPLEMENTED_UNVERIFIED | feedback rejectFinding and src/cli/arw.js feedback. Disposition is a preference signal | — |
| R17 | IMPLEMENTED_VERIFIED | eval scoreCase. Matcher controls tested, label quality remains external | eval-matcher-controls |
| R18 | IMPLEMENTED_UNVERIFIED | src/lib/behavior/execution.js ingest and records. External provenance and environment still matter | — |
| R19 | PARTIAL | payment-data. Recognized payment patterns and selected restricted transports only | payment-data, repository-review |
| R20 | PARTIAL | src/web/detail-reader.js detailReader, src/web/server.js and src/web/public/app.js. Queue recovery tested, accessibility and usability unknown | web-reader |
| R21 | PLANNED | No standalone contract asserted. Reuse R13 when compatible | — |
| R22 | UNKNOWN | R02 and R07 show specific pipelines. Arbitrary external composition needs an interface audit | — |
| R23 | PLANNED | [Vision](PRODUCT_VISION.md) horizon only. Split by job before investment, no blanket absence claim | — |
| R24 | IMPLEMENTED_UNVERIFIED | graph/explorer execute. Static flow is not execution | — |
| R25 | IMPLEMENTED_UNVERIFIED | evidence-graph inspect, src/cli/arw.js lines 857–860. Requires stored review | — |
| R26 | PARTIAL | related resolveRelated and freezeRelated. Only impact analyzeImpact downstream handling exercised here. No arbitrary service discovery claim | polyglot-impact |
| R27 | IMPLEMENTED_UNVERIFIED | report renderReport and brief buildBrief. Rendering cannot close a gap | — |
| R28 | IMPLEMENTED_UNVERIFIED | retro retrospective. Incomplete logs limit attribution | — |
| R29 | IMPLEMENTED_UNVERIFIED | checklist-mining mineChecklist and acceptProposal. Feedback is not a correctness oracle | — |
| R30 | IMPLEMENTED_UNVERIFIED | setup checkEnvironment and onboard onboardProject. Host execution requires appropriate permission | — |
| R31 | IMPLEMENTED_UNVERIFIED | watch pollOnce and notify notifyReview. Optional automation does not authorize intake, re-review or sending messages in manual workflows | — |
| R32 | IMPLEMENTED_UNVERIFIED | cleanup clean and src/cli/arw.js lines 808–811. Preview before removal, protect evidence | — |
| R33 | IMPLEMENTED_VERIFIED | repo-profile buildRepoProfile. [PI-09](../research/architecture/profiles.md) distinguishes tested hints from inferred deployment, actual framework coverage and proposed adaptive selection | repo-profile |

## Standalone use and composition

Target behavior for R21–R23. The evidence table above owns availability. R07 already derives decision tables and scenarios in formal mode. R13 transfers descriptions in a read-only brief. Neither establishes a standalone test generator or a general workflow runner.

| User starting point | Independent outcome | Optional connections chosen by the user |
| --- | --- | --- |
| BA supplies an approved rule | Inspect a decision table, boundary examples and open questions | Send selected examples to QA or a reviewer |
| QA supplies examples or a feature file | Prepare manual steps and observable outcomes for acceptance testing | Export a spreadsheet or Gherkin, or return ambiguous steps for clarification |
| Developer supplies examples and a component interface | Plan unit tests (UT) and their assertions | Add integration tests (IT) when dependency contracts and fixtures are available |
| Tech lead supplies a design and constraints | Review decisions and unresolved trade-offs before implementation | Attach selected decisions to a read-only handoff |
| Reviewer supplies a change and existing tests | Examine whether the tests distinguish the changed behavior | Link approved intent if available. Keep diff-only review independent |
| Maintainer supplies a revision and authorized control evidence | Identify assessed scope and missing evidence for a repository-wide question | Route unresolved checks to their owners |

Users may skip a step by supplying compatible evidence directly. They can branch one example into several outputs, combine results by source revision, pause for a decision or stop after any useful result. A failed integration environment leaves that check unresolved. It does not erase a completed manual case or turn generated code into a passing test. See [PI-12](../research/sdlc/test-design-and-composition.md) for examples and failure cases.

## Boundary for reuse

```text
1 Interface       CLI / dashboard / proposed import → scope and permission
2 Orchestration   plan → required checks → bounded jobs → validate → human decision
3 Data and state  pinned inputs → packets, attempts and gaps → hash-bound records
4 Reliability     isolation, budgets, integrity and recovery constrain every layer
```

For new independent steps accept a versioned input with scope, origin, revision and permissions. Return a typed result, references, limitations and next action. Reject incompatible or stale input before work. Preserve the last valid state on failure. No universal adapter is implied.

| Path | Feasibility and cost | Latency risk and fallback |
| --- | --- | --- |
| Snapshot | Reuse Git. Reading more blobs costs disk I/O and memory | Large trees delay previews. Narrow scope explicitly or stop on missing blobs |
| Planned review | Reuse driver. Calls, repairs and context consume provider and network budget | Slow dependencies dominate. Bound dispatch, preserve gaps and revalidate before resume |
| Evidence storage | Reuse frozen artifacts. History costs disk and maintenance | Revalidation adds reads. Block stale adoption and refresh explicitly |
| Reader | Reuse bounded detail reads. Large lists cost memory | Queue saturation can delay decisions. Retry failed reads without repeating review |

No throughput or p95/p99 SLA is established. Measure by workload before changing concurrency.
