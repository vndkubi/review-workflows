# PI-09 · Which checks apply to this change in this system?

2026-12-26 · FACT for current profile hints, PROPOSAL for selection below. H6, O04 and O15. The table is a decision aid, not a statement of adapter support.

[buildRepoProfile](../../../src/lib/repo-profile.js) lines 108–172 reads a revision tree, derives language counts, build systems, module hints, contracts, risk surfaces and archetypes. Contract examples are capped at 20 per kind. A fallback single-service hint does not prove deployment topology. [Profile fixtures](../../../test/repo-profile.test.js) exercise a polyglot monorepo and Go/Rust SDK. [Viewpoint checks](../../../src/lib/viewpoint-checks.js) already select from changed lines and rules. Reuse these parts before another classifier.

## Proposed four-layer contract

```text
1 Interface      selected revision + permitted external manifests + approved overrides
2 Orchestration  detect facts → identify affected contracts → lock applicable obligations
3 Data/state     revision, adapter, owner, evidence kind, freshness, gaps, result
4 Reliability    source validation, permission checks, cache isolation, recovery and audit
```

Record language and framework version, architecture and deployment scope, domain and data model, change kind, available evidence and required attributes separately. Each fact needs a locator and origin (observed, declared or inferred). A developer can correct a hint with an attributed override. An inference cannot waive a required check. Determine applicability before asking Luna. Send a question, affected excerpts, authority, one contrary example and expected response format only when reasoning remains. Every unresolved required ID survives fallback.

## Project decision matrix

Examples illustrate possible stacks. Read each row as trigger → evidence → focal [quality dimensions](../../product/QUALITY_MODEL.md). Combine rows for multi-surface systems.

| System and deployment | Domain, data or change | Independent input or oracle | Focus and blind spot |
| --- | --- | --- | --- |
| Web, React and browser | Form validation or locale totals | Accessible task and approved locale examples | Q02 Q17 Q18, DOM alone misses comprehension |
| Mobile, Kotlin/Swift on devices | Screen recreation and offline state | Device lifecycle trace, supported OS matrix | Q07 Q09 Q22, static lookup misses cancellation |
| Desktop, C# or Electron installed | Preferences format update | Prior user profile and migration fixture | Q05 Q22, platform-specific paths |
| Backend API, Java/Spring service | Monetary response or error code | Approved boundary example and consumer test | Q02 Q08, schema cannot settle rounding |
| Batch, Python scheduler | Rerun and cutoff time | Reconciled ledger across two executions | Q06 Q24, partial output |
| Library or SDK, Go/Rust package | Public signature or default behavior | Prior public API and client fixture | Q08 Q22, downstream clients absent |
| Browser extension, packaged JS | Background lifecycle or scope change | Approved manifest and browser task | Q09 Q10 Q11, supplied controls only |
| CLI, local or CI | Exit code and machine-readable output | Recorded stdout, stderr and exit expectations | Q08 Q21, scripts parse messages |
| Microservices, containers | Endpoint contract deployed out of order | Pinned provider and consumer versions | Q20 Q23, missing ownership |
| Monorepo, multiple build systems | Shared module or generated type | Build graph plus reverse dependencies | Q04 Q23, generated sources may be excluded |
| Events, broker and consumers | Message replay or schema addition | Old events, consumer expectations, deduplication key | Q05 Q24, delivery guarantees vary |
| Data pipeline, SQL and worker jobs | Null handling and backfill | Source counts and reconciled destination | Q05 Q16, late arrivals |
| Database, rolling migration | Readers coexist with new schema | Old/new read and rollback rehearsal | Q06 Q20 Q22, locking depends on workload |
| Infrastructure as code, managed environment | Resource replacement and drift | Approved sanitized plan, environment identity | Q19 Q20, plan differs from live state |
| Embedded, C/C++ on hardware | Timing or device-state update | Hardware-in-loop observations and timing limits | Q09 Q13, emulator cannot certify device timing |
| AI application, retrieval and inference | Prompt, corpus or model change | Versioned examples, independent ratings, repeats | Q11 Q25, nondeterminism and leakage |
| Legacy, mixed languages on premises | Undocumented rule migration | Characterization trace plus owner-confirmed exception | Q02 Q22, baseline may already be wrong |
| Plugin ecosystem, host and extensions | Host callback removal | Compatibility matrix and independent plugin fixture | Q08 Q23, optional extensions absent |
| Generated clients, schema registry | Generator update changes default encoding | Generator version, regenerated diff and golden messages | Q19 Q22, source-only review misses artifact drift |

### Reuse and costs

| Option | Engineering and runtime | Latency and fallback |
| --- | --- | --- |
| Keep existing profile and add evidence links | Small, tree scan scales with file count, retain small metadata | Measure preview p95 by tree size. Reuse pinned snapshot or show unknown |
| Import available external evidence | Medium per format, schema maintenance and authorized artifact storage | Parse locally, reject stale version. Link [ArchUnit](https://www.archunit.org/userguide/html/000_Index.html) Java bytecode rules or [Pact](https://docs.pact.io/) HTTP/message cases without executing target code |
| Build deeper graph adapters | Large, edges and index memory grow by ecosystem | Bound traversal, list omitted consumers and allow authorized direct reads |
| Prompt every dimension | High repeated token and cognitive cost | Reject as default. Extra prose cannot restore a missing oracle |

Example: changing a shared SDK default in a monorepo shipped by two services activates compatibility and consumer obligations. Resolve versions separately. A missing service checkout stays a named unknown. Require a reviewer-visible reason for both inclusion and exclusion. A stale graph can be worse than plain search.

X04 should compare fixed policy selection to profile-assisted selection on held-out archetypes. Score independently required obligations selected, irrelevant prompts, unsupported exclusions, missed callers, M05 and M15 with constant review authority. Include unknown stacks and conflicting owner hints. Zero calls for eligibility replay. Recheck after framework, topology, policy, adapter or deployment changes. No measured p95/p99 or universal framework coverage claim.
