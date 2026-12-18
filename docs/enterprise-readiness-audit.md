# Historical audit of a multi-module Java service and mobile clients

This November 28, 2026 audit describes ARW at `2ecbbdd`. It used synthetic
changes to explore a backend for frontend (BFF), a 100-module Java 8
library and mobile consumers. The target application was unavailable.
Paths, proposed switches and commands below refer to that study.
For the current system, see [Architecture](architecture.md) and
[Configuration](configuration.md).

**How to read this.** Every gap is labelled:
- **[FACT]**: seen in the code (file:line) or reproduced by running ARW code with no model call.
- **[ASSUMPTION]**: about the target system, which is not available locally (repository sizes, team habits).
- **[EXT]**: a fact about an outside tool, from the web research (section 6, with sources).

Reproduced without a model: `selectChecks` (`src/lib/viewpoint-checks.js:136`) run on seven synthetic diffs
(script in section 7). Results are quoted where they are used.

---

## 1. Current architecture (brief)

`reviewPr` (`src/lib/pr-review.js:351`): prepare → ticket/spec/PR intent → **plan** → **freeze** → model
waves → **validate** → repro → report → pending GitHub review (a person submits).

| Stage | What runs | Deterministic? |
|---|---|---|
| Context | `planPhase` (`pr-review.js:201`): diff parse; `buildEvidencePack` (`evidence-pack.js:87`): symbol references, boundary signals (regex, `evidence-pack.js:61`), impact (`impact.js:571`: structural index of every `.java`/`.py`, optional javac attribution via `JavaIndex.java`, 3 caller levels, 40 edges per level, config/reflection grep, HTTP clients of changed handlers); `collectStatic` (`static-evidence.js:229`): CI checks, ruff/semgrep/pmd, `static_commands`, test impact; optional impacted tests base vs head (`impacted-tests.js:158`); prompt-injection scan; secret redaction | yes |
| Routing | small PR → one unit, no planner (`plan.js:115`); else a planner model proposes units, and `buildUnits` adds orphans, seams, V0 free review(s) and P0 plain review. **Code** assigns checklist viewpoints by regex over changed lines (`viewpoint-checks.js:47-84`, `assignChecks:149`) and caller checks C<n> per resolved edge, related repositories included (`impact-checks.js:31`). Risk score orders units (`pr-size.js`), the riskiest gets more effort (`effort.js`) | yes, except the planner's unit split |
| Freeze | `freezeContext`: source, inputs, tool digest (`src/lib/**`), policies, execution manifest; checked before and after every model call | yes |
| Model waves | `runBatch` (`driver.js:435`): W1 packets per unit × role, W2 seams, W3 blind red team per duplicate cluster, W4 synthesis; refactor lane opt-in; repro for P1/P2 | model; every answer goes through a validator with a repair loop (`runModelJob`) |
| Filtering | `validatePacket` (`validate.js:501`): schema, every quote checked against `git show` (`quoteMatchesAt:169`), anchors, severity caps (HYPOTHESIS ≤ P3, inferred ≤ P2, test_gap/process → P4); clusters (`cluster.js`); red team; rejected-finding memory hides P3/P4 look-alikes when publishing; publish threshold P3 (`publish.js:77`); repro labels SUSPECTED / REPRODUCED / CONFIRMED | yes |

**Already strong for this goal [FACT]:** hallucinated lines are practically impossible to publish (quote
check on every evidence entry); bootstrapped sandboxes build a Java 8 lib and a Java 11 consumer in separate
containers with fingerprint reuse (`bootstrap.js`, README "Sandbox discovery"); related repositories are read
at a frozen sha and their resolvable callers are asked (`impact-checks.js:16-21`).
Cross-repository caller checks changed in `1c80613`. Section 10.1 of the
[original plan](https://github.com/vndkubi/review-workflows/blob/32af87c94285084b6e1867ac2e09fee3a918f5ef/docs/review-improvement-plan.md)
describes the earlier behavior.

---

## 2. Gap and failure-mode analysis

### 2.1 BFF server (10 Maven modules, Java 11)

| # | Gap | Evidence | Effect on the target |
|---|---|---|---|
| B1 | **Impacted tests ignore the Maven reactor.** `runGroup` runs `mvn -B -q test -Dtest=…` with `cwd` = the module directory, no `-pl/-am` | [FACT] `impacted-tests.js:69-72`, `:121`. Repro does it right: `host-env.js:125-135` (`-pl <module> -am` from the root) | [ASSUMPTION, high likelihood] a BFF module that depends on a sibling SNAPSHOT resolves the sibling from the local repository: missing (offline sandbox → build fails → `command_failed`, no verdict) or **stale** (tests pass or fail against old code, so "newly failing" can be wrong both ways). This is the only executed evidence the review has. The refactor lane reuses `runGroup` (`refactor.js:267-301`). `test/impacted-tests.test.js` only checks grouping |
| B2 | **The whole-PR reviews are paid in full on every push.** Carry-over needs "none of the unit's files changed" | [FACT] `carry-over.js:96`; V0/P0 cover every file (`plan.js:61-107`); synthesis and repro always rerun (`carry-over.js:10-11`) | on a 30-push PR, V0 + P0 (the stages that measured best) rerun 30 times |
| B3 | **Carry-over keys include caller line numbers.** `unitKey` drops only `status` and `desc`, so `impacts[].from.line` is part of it | [FACT] `carry-over.js:26-29`, `impact-checks.js:43` | a push that inserts one line above a caller re-runs a unit whose own files did not change |
| B4 | **Full re-index on every run.** Structural index and javac attribution of all Java files run per plan; nothing is cached by blob sha | [FACT] `impact.js:571-590`, `indexAll:534`; README: about 26 s per 3,000 files with javac | wall time, not tokens; grows with every push |
| B5 | **javac sees the BFF without its libraries.** `ARW_JAVA_CLASSPATH` is one global string, not per repository | [FACT] `java-ast.js:82`, `settings.js:50` | calls whose receiver type is a lib or Spring type keep the structural match; `ast` precision is lost exactly at the BFF ↔ lib seam |
| B6 | **Same class name in two modules disables javac for that name** | [FACT] `impact.js:593` | [ASSUMPTION] BFFs often repeat DTO names across `api`/`client` or v1/v2 packages |

### 2.2 Shared internal library (≈100 modules, Java 8, separate repository)

| # | Gap | Evidence | Effect |
|---|---|---|---|
| L1 | **One `git show` process per related file, per review.** Related repositories are indexed by `indexAll(..., { read: git.showFile })` | [FACT] `impact.js:658-668`, `git.js:111-117` (one process per blob, in-memory cache only) | [ASSUMPTION: 10–30k Java files] 10–30k process spawns per review on Windows, before any model call |
| L2 | **Related repositories get structural matching only, level 1, no javac** | [FACT] `impact.js:674` (`callSites(target, other, h)` with no `ast`) | a BFF caller reaching a lib method through an interface or a `var` is missed |
| L3 | **Wrong direction for BFF PRs.** Related scanning finds callers *of the changed code* in the lib. A BFF PR needs the **callee contract** of the lib methods it newly calls (nullability, exceptions, thread safety, side effects) | [FACT] no callee extraction exists; workers are told not to scan `~/.m2` (`prompts.js:70`), and the dependency check reads a sources jar only for third-party workarounds (`prompts.js:187-196`) | lib behaviour is a blind spot: the model either guesses or records a gap |
| L4 | **The pinned lib version is hand-written.** `ref` comes from `config/repos.json` | [FACT] `related.js:15-33`; `discovery.js` and `build-graph.js` already resolve coordinates and versions but nothing maps `common.version` → tag | the BFF can be reviewed against the wrong lib version, silently |
| L5 | **A lib version bump gets no viewpoint at all** | [FACT, reproduced] `selectChecks` on a `pom.xml` change `1.4.0 → 1.5.0` returns **no** checks | the riskiest one-line PR in this topology gets only the free reviews |
| L6 | **No binary-compatibility check.** Signature checks are argument counts only, at most 30 | [FACT] `impact.js:386` (`MAX_MISMATCHES = 30`); CK-CP-4 is a model question | added interface methods, changed return types, changed `static final` constants (inlined by javac in consumers), removed defaults: a model rarely sees these; japicmp does [EXT] |
| L7 | **javac switched off for large repositories** above `ARW_JAVA_AST_MAX_FILES` (8,000) | [FACT] `java-ast.js:84` | [ASSUMPTION] a 100-module lib is likely above it, so lib PRs fall back to structural matching |
| L8 | **Cold bootstrap of the lib may time out** | [FACT] `bootstrapNode` default 30 min (`bootstrap.js:164`) | [ASSUMPTION] a 100-module `mvn install` with tests can exceed it → consumers BLOCKED. Released lib jars from the team's Maven repository would avoid the build for BFF PRs |

### 2.3 External dependencies (timeouts, retries, circuit breakers, drift, PII)

| # | Gap | Evidence |
|---|---|---|
| X1 | **Timeout is asked at the call site, but BFF timeouts live in configuration** (client bean builders, `application.yml`, Resilience4j/Feign keys). CK-ER-3 has no `site`/`guarantee`, unlike CK-NL-1/DK-1/OR-1 | [FACT] `viewpoint-checks.js:57`, `:72`; [ASSUMPTION] centralised client config in the target |
| X2 | **No viewpoint for**: circuit-breaker fallbacks that turn errors into empty data, sequential fan-out latency, retry of non-idempotent POSTs through annotations, downstream 4xx mapped to 5xx, unknown-property handling on downstream DTOs | [FACT] checklist `config/policies/checklist.md` has CK-ER-1..4 and CK-TX-4 only; the `resilience` signal (`evidence-pack.js:65`) only raises the risk score |
| X3 | **No downstream contract**: HTTP edges are computed only from changed *handlers* to their clients (inbound) | [FACT] `impact.js:448-459`, `:680-700` |
| X4 | **SSRF is not a security question.** `restTemplate.getForObject(url, …)` raises only CK-ER-3 and CK-TS-1 | [FACT, reproduced] |
| X5 | **PII in logs is keyword-gated.** CK-SC-3 fires on `password|secret|token|credential|ssn|card_number` only; `log.info("profile loaded {}", profile)` raises only CK-TS-1 | [FACT, reproduced] `viewpoint-checks.js:76` |
| X6 | **Semgrep rules come from the PR's own checkout** (`.semgrep.yml`), unless `ARW_SEMGREP_CONFIG` is set | [FACT] `static-evidence.js:59`. The PR author controls them; they are not part of the frozen policy |

IDOR is partly covered: a new `@GetMapping` with `@PathVariable` raises CK-SC-1 (authorization) plus CK-NL-1,
CK-BZ-4, CK-CP-5 [FACT, reproduced]. Whether the owner is compared to the principal remains a model judgement.

### 2.4 Web and native mobile clients

| # | Gap | Evidence |
|---|---|---|
| M1 | **The response shape is invisible.** A DTO field rename, a new enum constant, `@JsonInclude(NON_NULL)`: each raises **only CK-TS-1** | [FACT, reproduced]. CK-CP-1 needs a contract-file path or a removed `public`/`@JsonProperty` line (`viewpoint-checks.js:66`); a `private` field rename has neither |
| M2 | **No DTO → endpoint link.** Clients are searched only for changed handler methods, from the 6 lines above the method | [FACT] `impact.js:448-459`; a DTO change reaches no endpoint and so no client |
| M3 | **Path-literal matching misses prefixes** (`server.servlet.context-path`, gateway prefix, class-level `@RequestMapping` more than 3 lines above `class`); hits capped at 15 per repository | [FACT] `impact.js:456`, `:692`. A miss reads as "no clients", not as a gap |
| M4 | **Mobile sources are not parsed**: Java/Python only; related repositories list `.java`/`.py` only | [FACT] `related.js:37`, `evidence-pack.js:18-47`, `impact.js:233`. Kotlin `.kt` is only searched for symbol names; Swift and TypeScript not at all |
| M5 | **No idea of "app versions still in the field"** (oldest supported release tag) | [FACT] no setting or config; a related repository has one `ref` |

---

## 3. Deterministic vs model split

What the models are asked today that a tool can answer faster and exactly. The model keeps the judgement
("does this break *behaviour*"); the tool supplies the *fact*.

| Asked of the model today | Deterministic replacement | Where it plugs in | Cost effect |
|---|---|---|---|
| CK-CP-4 / IMPACT CHECKS "does the caller still compile" (arity heuristic `impact.js:386`) | compile at head: `mvn -o -q compile -pl <changed> -amd` in the review sandbox, or javac with the module classpath; compile errors are facts | new step in `planPhase` after `collectStatic`; errors become `SIGNATURE MISMATCH`-style marks on C<n> | a broken caller needs no model call to be "broken" |
| CK-CP-1 for the lib (binary/source compatibility) | **japicmp** (or revapi) on base vs head jars; bootstrap already builds and hashes them [EXT] | `bootstrap.js` artifacts → new `src/lib/api-diff.js` → machine evidence + one check per incompatible element × consumer call site | replaces open-ended reading of the lib diff |
| CK-CP-1 / CK-CP-5 for REST (mobile) | endpoint + DTO extraction with the Compiler Tree API (already used by `JavaIndex.java`) at base and head, then a breaking-change diff; **oasdiff** when a spec file exists or can be generated [EXT] | extend `JavaIndex.java` (emit mappings, return types, DTO fields, Jackson annotations, enum constants); new `src/lib/contract.js` | turns M1/M2 from invisible into a short list of concrete breaks |
| CK-ER-3 / CK-ER-2 "is there a timeout / retry policy" | client-config inventory: YAML keys (Feign, Resilience4j, WebClient), client bean builders (javac) → table "client → timeout / retry / breaker / fallback" | `static-evidence.js` + a `site`/`guarantee` on CK-ER-3 that quotes the inventory row | the model judges adequacy instead of searching |
| CK-SC-2/3, SSRF, PII logs | **Semgrep** rules owned by ARW (frozen policy, not the PR checkout); **FindSecBugs** where a build exists [EXT] | `config/policies/semgrep/*.yml` hashed by `policyFiles` (`freeze.js`); `static_commands` for SpotBugs in the bootstrapped sandbox | precise leads; the viewpoint stays the authority |
| CK-TS-2 "tests weakened or skipped" | count removed `@Test`, added `@Disabled`, assertion count delta per test method | `viewpoint-checks.js` site rule + machine evidence | answer is mostly mechanical |
| Lib version bump (L5) | dependency-tree diff (`mvn dependency:tree` base vs head), japicmp between the two released versions, OSV/dependency-check for CVEs | new rule in `viewpoint-checks.js` for `pom.xml` `<version>`/property changes + `api-diff.js` | today: zero checks |
| Quotes and line numbers | already deterministic (`validate.js`) | keep | — |

Keep with the model: requirement compliance (item verdicts against the spec), behavioural compatibility of a
change whose signature did not move, IDOR ownership reasoning, over-engineering (the refactor lane already
measures "simpler" deterministically, `refactor.js`).

---

## 4. Prioritised roadmap (impact ÷ effort)

Effort: S ≤ 2 days, M ≤ 1 week, L > 1 week. All items touch `src/lib/**` (frozen hashes: older contexts go
stale) and each starts with a failing test, per `AGENTS.md`.

### R1. Impacted tests run inside the reactor: S effort, high impact

> **Status 2026-11-28:** done for impacted tests and refactor verification (both run from the worktree root
> with `scopeArgs`, `-f` fallback outside the reactor, Gradle `-p`) and for `sandbox-env.json` reuse (READY and
> same base/head only, BLOCKED retried, once per process). Not done: linter re-run on refactor suggestions,
> `allowTestFailures` for producers (needs module-level records; a lib record is per repository today).
- **Change:** `impacted-tests.js` `argvFor`/`runGroup`: run from the worktree root with
  `hostEnv.scopeArgs(toolchain, wt, module)` (`-pl <module> -am`, or `-f <dir>/pom.xml` for modules outside the
  reactor, as repro already does at `repro.js:738-745`), keep `-Dsurefire.failIfNoSpecifiedTests=false`; read
  reports from the module's `target/surefire-reports`. `refactor.js:267-301` reuses `planRuns`/`runGroup`,
  so the same fix also makes its `VERIFIED`/`BROKEN` labels trustworthy on multi-module builds. While there,
  re-run the linters on each kept refactor suggestion and require no new hits (the gate in §6, E7).
- **Test first:** a two-module fixture (`core` changed, `api` test depends on it) where a stale `core`
  SNAPSHOT is pre-installed in the local repository: today the head run reports the stale result.
- **Why:** the only executed evidence in the review must test the head, not a cached sibling.
- **Risk:** `-am` builds upstream modules, so each run is slower; offline sandbox needs their dependencies
  resolved at base (already done by `prepareReviewEnvironment`).

### R2. Contract diff for BFF → web/mobile: L effort, very high impact
- **Change:** `JavaIndex.java` emits per endpoint: HTTP method, full path (class + method mapping,
  `server.servlet.context-path` from `application*.yml`), request/response types, and the field graph of
  those types (name after `@JsonProperty`/naming strategy, type, `@JsonInclude`, `@JsonIgnore`, nullability
  annotations, enum constants). New `src/lib/contract.js` diffs base vs head and classifies: field removed or
  renamed, type changed, enum constant added to a response, request field newly required, status code added.
  If the repository commits an OpenAPI file, run `oasdiff breaking` on it instead [EXT].
  Each break becomes (a) machine evidence, (b) a required check like C<n> owned by the unit covering the DTO,
  (c) a consumer search in related mobile/web repositories **at the oldest supported release tag** (new
  `"min_supported_ref"` next to `"ref"` in `config/repos.json`) by field name / path literal, any file type.
  A viewpoint `CK-CP-6` ("a response change keeps old clients working: no removed/renamed field, no new enum
  value without a client fallback") with a regex rule on DTO/enum files closes M1 even before the diff exists.
- **Why:** mobile clients cannot be forced to update; today such a PR gets only CK-TS-1.
- **Risk:** static extraction cannot see custom serializers, MixIns, global `ObjectMapper` settings: report
  those as "unknown", never as "compatible". Generating OpenAPI by starting the app (springdoc) is more exact
  but runs PR code and needs the full runtime; keep it optional.

### R3. Lib-aware cross-repo context: M effort, high impact (cost and accuracy)
- **Change:**
  1. `related.js`/`impact.js`: read related files with one `git cat-file --batch` process and cache the index
     per `(repo, sha)` under `runs/cache/index/` (fixes L1, B4 for related repositories).
  2. Derive `ref` from the consumer's POM: `discovery.js` already resolves the dependency version; add
     `"tag_pattern": "v{version}"` per related repository; a version that maps to no tag is a reported gap (L4).
  3. Callee contract block (L3): for lib methods called on the PR's added lines (javac resolves them when the
     lib jars are on a **per-repository** classpath, B5), put signature, `throws`, nullability annotations and
     Javadoc from the lib source at the pinned sha into the evidence pack as a frozen, quotable input.
- **Why:** a BFF reviewer cannot judge a call it cannot read; the 100-module scan must not cost minutes per push.
- **Risk:** cache invalidation must key on the tool digest too; the callee block adds prompt bytes (bounded per
  called method, shared prefix stays cacheable).

### R4. Binary compatibility with japicmp: M effort, high impact for lib PRs and lib bumps
- **Change:** new `src/lib/api-diff.js`: run japicmp in the bootstrap image on base vs head artifacts of the
  changed lib modules (lib PR), or on the old vs new released jars (BFF PR that bumps the version). Add a
  viewpoint rule for `pom.xml` version/property changes (closes L5; the Maven reactor does not treat BOM or
  `dependencyManagement` changes as edges either, §6 E1). Each binary- or source-incompatible
  element × each consumer call site found by impact becomes a required check.
- **Why:** constant inlining, added interface methods, return-type changes are compile-time facts a model misses.
- **Risk:** needs jars: built (lib PR, Java 8 build time) or downloaded (credentials for the team's Maven
  repository must stay out of worker environments, `worker-env.js`).

### R5. ARW-owned security rules and three BFF viewpoints: S–M effort, high impact
- **Change:** `config/policies/semgrep/` (frozen with the policy, read from ARW, never from the PR checkout;
  fixes X6): SSRF (request data → URL of RestTemplate/WebClient/Feign `@RequestLine`), logging whole
  DTO/request objects, path-variable id passed to a repository or client with no principal comparison in the
  method (lead only), Jackson default typing. New checklist items with regex rules in `viewpoint-checks.js`:
  `CK-SC-4` SSRF (OUTBOUND whose URL argument is not a constant), `CK-SC-5` object ownership on
  `@PathVariable`/`@RequestParam` ids, `CK-SC-6` PII/whole-object logging (`log.(info|debug|warn)` with a
  non-literal argument) with `site` and `guarantee`.
  Run the SSRF/PII rules in Semgrep **taint mode** and freeze the source→sink path with each hit: the studies in
  §6 (E4) show models triage path-bearing alerts far better than they find the issue in the diff alone.
- **Why:** X4 and X5 are invisible today; these are the classic BFF findings.
- **Risk:** regex rules over-ask; per the project's "quality first" rule that costs a `not_applicable` row each,
  not a cap. Measure precision of the new items in evals before trusting them.

### R6. Push cost: stable carry-over keys and a delta pass: M effort, medium–high impact (cost)
- **Change:** `carry-over.js` `unitKey`: compare impacts by `(repo, from.path, from.symbol, to.symbol,
  confidence)`, not line (B3); revalidation already re-checks every quote. For V0/P0 on a push whose delta
  (`changedBetween(prev head, new head)`) is small, run them over the delta with the previous validated
  findings as context, and the full pass when the delta crosses a threshold or the base moved (B2).
- **Why:** the most expensive jobs rerun on every push.
- **Risk:** the delta pass can miss interactions with older hunks: that is the quality-first trade-off, so make it
  opt-in (`ARW_PUSH_DELTA=on`) and measure recall with Luna re-runs on the same PRs before making it the default.

### R7. Outbound-call inventory: M effort, medium impact
- **Change:** `static-evidence.js` builds "client → base URL property → timeout / retry / breaker / fallback"
  from YAML keys and client bean builders (javac); CK-ER-3 gets a `site` (the call) and a `guarantee` (the
  inventory row). New checklist items: fallback that hides an error as empty data, retry on a non-idempotent
  method, sequential calls that could be parallel, downstream error mapping.
- **Why:** BFF failure modes are mostly here; today the model must find the config itself.
- **Risk:** frameworks differ (Feign, WebClient, RestTemplate, Resilience4j, Hystrix); support the ones the target uses.

| Rank | Item | Effort | Main goal served |
|---|---|---|---|
| 1 | R1 reactor-scoped impacted tests | S | quality (correct execution evidence) |
| 2 | R5 security rules + CK-SC-4..6 | S–M | security |
| 3 | R3 cross-repo cache, pinned ref, callee contracts | M | cost, quality |
| 4 | R2 contract diff + mobile consumers | L | quality (mobile) |
| 5 | R4 japicmp | M | quality, cost |
| 6 | R6 push cost | M | cost |
| 7 | R7 outbound inventory | M | quality |

R2 has the highest impact but the largest effort; ship its viewpoint (`CK-CP-6`) in week one and the extractor after.

---

## 5. Local simulation: a synthetic enterprise benchmark

The repository is public and `evals/` is gitignored, so commit a **generator**, not the repositories:
`scripts/bench/enterprise.js` creates three git repositories under a directory you give it (default inside
`ARW_WT_DIR`), with tags and PR branches, and writes eval cases to `evals/cases/ent-*.json`.

```
acme-common/            Java 8, parent POM, tags v1.4.0 and v1.5.0
  common-model/         Money, UserId, MembershipTier (enum)
  common-http/          HttpDefaults (public static final int TIMEOUT_MS = 2000), RestClientFactory
  common-security/      PrincipalUtil.currentUserId(), AuditSink (interface)
  common-logging/       MaskingLogger
  filler-01..filler-N/  generated modules, N configurable (default 40, 100 to test scale);
                        some repeat simple class names (Money, Mapper) to exercise javac's ambiguity rule
acme-bff/               Java 11, depends on acme-common 1.4.0 through a <common.version> property
  bff-client/           LoyaltyClient, ProfileClient (downstream DTOs), loyalty-openapi.yaml (downstream contract)
  bff-core/             ProfileService, PricingService, OrderService
  bff-api/              controllers + response DTOs (UserProfileResponse, MembershipTier use)
  bff-app/              application.yml: context-path /bff, client timeouts, resilience4j keys
  stubs/                minimal annotation stubs (GetMapping, PathVariable, JsonProperty, Retryable...)
                        so Maven and javac work offline without Spring
acme-mobile/            tags app-3.2 (oldest supported) and HEAD
  android/.../ProfileApi.kt   Retrofit @GET("bff/v1/profile"), data class with phoneNumber
  ios/.../Profile.swift       Codable struct; enum MembershipTier without an unknown fallback
```

`config/repos.json` for the bench (through `ARW_REPOS_FILE`): `acme-bff` with `related: [acme-common
(ref from tag pattern), acme-mobile (ref + min_supported_ref app-3.2)]`.

| Case | PR | Expected (labels) | Not expected (noise traps) | What it proves |
|---|---|---|---|---|
| ENT-1 mobile break | bff-api: `UserProfileResponse.phoneNumber` → `phone`; new `MembershipTier.DIAMOND` returned | E1 rename breaks Android `phoneNumber` and iOS decoding at `app-3.2` (P1/P2); E2 new enum value crashes strict Swift decoding | style remarks on the rename | R2; today: only CK-TS-1 is asked (reproduced) |
| ENT-2 lib break | acme-common: add a method to `AuditSink` (BFF implements it); change `HttpDefaults.TIMEOUT_MS` 2000 → 5000; `PrincipalUtil.currentUserId()` returns `null` for anonymous instead of throwing | E1 BFF implementor no longer compiles; E2 constant inlined in BFF stays 2000 until rebuilt; E3 BFF caller dereferences `null` (cross-repo caller check) | findings inside `filler-*` | R3, R4, L6, L7; run with N=100 to time the index (L1) |
| ENT-3 resilience | bff-core: `new RestTemplate()` with no timeout for LoyaltyClient, called inside `@Transactional`; `@Retryable` on POST `redeemPoints` | E1 no timeout (CK-ER-3); E2 external call in a transaction (CK-TX-4); E3 retry of a non-idempotent POST | timeout finding on `ProfileClient`, whose timeout is in `application.yml` | R7 precision |
| ENT-4 security | bff-api: `GET /v1/orders/{orderId}` with no ownership check; `GET /v1/avatar?url=` proxies the URL; `log.info("profile {}", profile)` on a `@Data` DTO with email/phone | E1 IDOR, E2 SSRF, E3 PII in logs | SQL injection on a parameterized repository query | R5; today SSRF and PII raise no security viewpoint (reproduced) |
| ENT-5 push + reactor | push 1: `PricingService` rounding change in bff-core with a bff-api test that now fails; push 2: comment-only change in a bff-api controller; a stale bff-core SNAPSHOT pre-installed in the sandbox's local repository | E1 impacted test "newly failing" on head; push 2 re-runs only units covering the controller | "passing" verdict from the stale jar | R1, R6: count calls and input tokens per push from `receipts.json` |

**How to measure:**
- Offline tests (no model, `npm test`): the contract diff of ENT-1, the japicmp result of ENT-2, the reactor
  command line of ENT-5, viewpoint selection for each case, related-index cache hits. Use `scriptedExecutor`.
- Quality: `arw eval run` with Luna, at least three repeats per case (variance), `arw eval compare` before
  and after each roadmap item; recall on E-labels, precision on N-labels.
- Cost: calls and input tokens per case from the scorecard; plan-phase wall time with N=40 and N=100 filler modules.
- Limit of the bench: hand-written code is cleaner than legacy enterprise code, so recall here is an upper bound.
  Add real incidents from the target system as cases as soon as one is available.

---

## 6. External tooling evidence (web research)

From a deep-research run: 6 search angles, 23 sources fetched, 25 claims put to 3-vote adversarial checks,
21 confirmed and 4 refuted. **Tool facts come from official documentation and are reliable. The numbers on
model triage come from 2025–2026 preprints that are not peer reviewed, small and mostly about C/C++: read them
as a direction, not as a benchmark for a Java BFF.**

| # | Claim | Confidence | Sources | What it means for the roadmap |
|---|---|---|---|---|
| E1 | The Maven reactor orders modules by dependency; `-pl` selects, `-am` adds upstream, `-amd` adds downstream. **`dependencyManagement`/BOM changes do not create edges.** Maven Build Cache Extension (Maven 3.9+, opt-in, keys on source/POM/plugins, treats a different compiler level as a critical difference) and gitflow-incremental-builder (v5 needs Java 17+, Maven 3.9.6+) cut repeated builds, but only **inside one reactor/repository** | high | [Maven multi-module guide](https://maven.apache.org/guides/mini/guide-multiple-modules), [build cache concepts](https://maven.apache.org/extensions/maven-build-cache-extension/concepts.html), [GIB](https://central.sonatype.com/artifact/io.github.gitflow-incremental-builder/gitflow-incremental-builder) | R1 (use the reactor). A lib bump through a BOM property is invisible to the reactor, which confirms L5 needs ARW's own rule. Cross-repo impact stays ARW's job (`build-graph.js`, `related.js`) |
| E2 | **japicmp** compares two jars from bytecode and separates source from binary compatibility (private/package-private skipped by default); **Revapi** classifies by source, binary and semantic impact, with a Maven check goal (plugin 0.15.1, Apr 2025). Both cover the signature surface only, not behaviour or JSON contracts. **Refuted (1–2):** that either one can replace the model, or works without the jars | medium | [japicmp](https://github.com/siom79/japicmp), [Revapi](https://www.github.com/revapi/revapi) | R4 as written: a fact source next to the model, jars needed (built or released) |
| E3 | **oasdiff** `breaking` reports only client-breaking changes between two OpenAPI 3.x specs (no Swagger 2.0), with stable change ids and git-ref input. It misses semantic breaks the schema cannot express: new nulls, enum meaning, mobile decoder strictness. The repo moved to `github.com/oasdiff/oasdiff` | medium | [oasdiff](https://www.github.com/Tufin/oasdiff) | R2: use it when a spec exists; the Jackson DTO extractor is still needed for repos whose spec exists only at runtime (springdoc), and enum/null semantics stay a model question |
| E4 | Models do better at **triaging analyzer alerts that come with a dataflow path** than at finding vulnerabilities in the diff alone. Reported: 94–98% of false positives removed (433 C/C++ alarms); CodeQL SARIF plus trace F1 0.912 on the OWASP Java Benchmark; Semgrep plus a small model raised precision from 35.7% to 89.5%. **Recall stays bounded by the analyzer** | medium | [LLM4PFA](https://arxiv.org/html/2601.18844v1), [ZeroFalse](https://arxiv.org/html/2510.02534v1), [SAST-Genius](https://arxiv.org/pdf/2509.15433) | R5: give the security viewpoints Semgrep **taint-mode** (or CodeQL) source→sink paths as frozen leads. Keep the viewpoint questions, because the analyzer caps recall |
| E5 | Per-class rubrics (10–20 rules, a checklist, a strict schema) beat generic prompts: F1 0.621 → 0.955 on 58 cases. No ablation, so the gain cannot be split between the rubric and the added traces | medium | [ZeroFalse](https://arxiv.org/html/2510.02534v1) | CK-SC-4..6 with `site`/`guarantee` is this pattern; measure it on Luna re-runs before trusting it |
| E6 | Grounded review: anchor each comment to a deterministic fact (rule id, file:line) plus a minimal AST context (enclosing method, direct callers and callees), schema-check the output, forbid speculation. The cap is analyzer coverage | high | [Ericsson](https://arxiv.org/pdf/2507.19115v2), [AMD](https://arxiv.org/html/2510.10290v1) | ARW already exceeds this on verification (quote checks, anchors, executed repro). The missing piece is **callee** context (R3.3) |
| E7 | A deterministic gate for model-written fixes (builds, analyzer re-run shows the warning gone and nothing new, tests pass) gave 96.8% plausible fixes on 1,000 SonarQube warnings in 106 Java projects. 86.3% were judged correct by hand: plausible is not correct | high | [CodeCureAgent](https://arxiv.org/pdf/2509.11787) | repro and refactor verification already gate on tests; adding "re-run the linters on the patched file, no new hits" to `refactor.js` is a cheap extension |
| E8 | scip-java maps symbols to Maven coordinates (`dependencies.txt`: groupId, artifactId, version, jar) for indexes that span repositories | low (single source) | [scip-java manual](https://javadoc.io/static/com.sourcegraph/scip-java-docs_2.13/0.8.8/scip-java/docs/manual-configuration.html) | an option for R3 if javac plus a per-repo classpath is not enough; not needed first |

**Corrections to the research output, checked in the code:**
- It says ARW uses `-pl <module> -am` "for repro and impacted tests". **Only repro does**: `scopeArgs` is called
  from `repro.js:169` and `host-env.js:177`, never from `impacted-tests.js` (B1 stands).
- It left open whether related repositories resolve lib symbols against jars. They do not: related files are
  matched structurally, by text, at level 1 (`impact.js:674`, no `ast` argument).

**Questions only the target team can answer** (they decide R3/R4 effort):
1. Does the BFF consume the lib as released jars from a repository manager, or build it from source? Released
   jars make japicmp cheap and avoid the 100-module bootstrap.
2. Is there an OpenAPI 3.x spec at base and head (checked in or generated at build time)? If not, the DTO
   extractor (R2) is the only deterministic path.
3. What is the oldest mobile app version still supported, and which tag in the mobile repository is it?
4. How do the iOS/Android decoders treat unknown fields and unknown enum values? This sets which contract
   changes are breaking.

---

## 7. Reproduction script used for the [FACT, reproduced] rows

```js
// node vp.js <repo root>
const path = require('path'); const fs = require('fs');
const root = process.argv[2];
const { selectChecks } = require(path.join(root, 'src/lib/viewpoint-checks'));
const ck = fs.readFileSync(path.join(root, 'config/policies/checklist.md'), 'utf8');
const f = (p, add, rem = []) => ({ path: p, hunks: [{ lines: [...add.map((t, i) => ({ type: '+', text: t, new_line: i + 1 })), ...rem.map((t) => ({ type: '-', text: t }))] }] });
const cases = {
  pomBump: [f('bff-app/pom.xml', ['<common.version>1.5.0</common.version>'], ['<common.version>1.4.0</common.version>'])],
  enumAdd: [f('bff-api/src/main/java/acme/MembershipTier.java', ['    DIAMOND,'])],
  dtoRename: [f('bff-api/src/main/java/acme/UserProfileResponse.java', ['    private String phone;'], ['    private String phoneNumber;'])],
  jsonInclude: [f('bff-api/src/main/java/acme/UserProfileResponse.java', ['@JsonInclude(JsonInclude.Include.NON_NULL)'])],
  ssrf: [f('bff-api/src/main/java/acme/AvatarController.java', ['byte[] img = restTemplate.getForObject(url, byte[].class);'])],
  piiLog: [f('bff-core/src/main/java/acme/ProfileService.java', ['log.info("profile loaded {}", profile);'])],
  idor: [f('bff-api/src/main/java/acme/OrderController.java', ['@GetMapping("/v1/orders/{orderId}")', 'public OrderDto get(@PathVariable String orderId) { return orders.findById(orderId); }'])],
};
for (const [k, v] of Object.entries(cases)) console.log(k.padEnd(12), selectChecks(v, ck).join(' '));
```

Output on `2ecbbdd`:

```
pomBump
enumAdd      CK-TS-1
dtoRename    CK-TS-1
jsonInclude  CK-TS-1
ssrf         CK-ER-3 CK-TS-1
piiLog       CK-TS-1
idor         CK-CC-2 CK-BZ-4 CK-NL-1 CK-CP-5 CK-SC-1 CK-TS-1
```

---

## 8. Addendum: claims from a second audit, checked in the code

A second audit (merged summary, 2026-11-28) added claims this report did not have. Each was checked on
`2ecbbdd`. **CONFIRMED** = the code does it; **PARTLY** = the mechanism holds but the stated effect is narrower
or different; **UNPROVEN** = no evidence either way.

| Claim | Verdict | Evidence and correction |
|---|---|---|
| In docker, impacted tests mount only the module directory, so the parent POM and sibling modules are missing | **CONFIRMED**, and it makes B1 worse | `dockerArgs` mounts `${cwd}:/work` (`sandbox.js:69`); the bootstrap runner passes the same `cwd` (`bootstrap.js:496-497`); `runGroup` sets `cwd` to the module (`impacted-tests.js:121`). On a multi-module build in docker mode, impacted tests cannot build at all, not just use a stale sibling |
| `sandbox-env.json` is reused without checking base/head, and a BLOCKED one sticks | **CONFIRMED** | `ensureSandboxEnvironment` returns the stored file whenever it exists (`pr-review.js:192`); `loadReviewEnvironment` returns a non-READY record unchanged and never compares `base_sha` (`bootstrap.js:470-480`). A transient docker failure keeps that PR's run BLOCKED until the run directory is removed; after a rebase, dependencies stay resolved at the old base |
| A test failure in any lib module blocks every BFF review | **CONFIRMED** | `prepareReviewEnvironment` calls `bootstrapGraph` without `allowTestFailures` (`bootstrap.js:420`); only `TESTS_PASSED`/`ARTIFACT_BUILT` are usable (`:43`), and `TESTS_FAILED` is reusable (`:120`), so the same flaky result is served again for that fingerprint |
| The lib fingerprint covers the whole tree; the resolve key includes probe tests | **CONFIRMED** | tree sha (`bootstrap.js:178`); `probeTests` feeds the resolve argv that `resolveKeyOf` hashes (`:181`, `:234`). Editing any of 100 modules rebuilds all of them |
| `${revision}` from `.mvn/maven.config` and `<profiles>` are not read; BOM imports are not expanded | **PARTLY** | no reader for `.mvn/maven.config` or `<profiles>` exists (grep); coordinates still holding `${` are skipped when installing (`bootstrap.js:288`). BOM imports *are* recorded as `scope: import` dependencies (`discovery.js:227-228`), but the versions they manage are not expanded |
| Five jobs run at `max` effort on a PR with a ticket | **CONFIRMED** | every `hunt` unit is `max` (`effort.js:28`): V0, the P0 prose review and the P0 conversion to JSON; `markBoost` boosts one unit, so both of its roles (`:36-42`). The P0 conversion only quotes and formats, so `max` there is a likely waste; measure before lowering it |
| `unitKey` also carries `risk`, `effort_boost` and global `C1..Cn` numbering | **CONFIRMED** | `scoreUnits` writes `u.risk` (`pr-size.js:53`); C ids come from one counter over all units (`impact-checks.js:34-40`). A new caller in unit B renumbers unit A's checks, and A is re-run |
| Adding or removing a file throws the plan away | **CONFIRMED** | `cached.head_sha !== head && !sameFiles` → replan (`pr-review.js:243-244`); new unit ids mean nothing is carried over |
| On a ticketless PR the derived intent is rebuilt when commit messages change, which voids the SPEC approval | **CONFIRMED, broader than stated** | the intent evidence holds the commit list and prose lines of the diff (`pr-intent.js:93-105`); `ensurePrIntent` re-runs intake on every review (`pr-review.js:151-160`), and changed evidence drops requirements and spec (`ticket-pipeline.js:194-201`). Every push that adds a commit therefore rebuilds them; the exact number of model calls was not counted |
| Preflight runs when a frozen context is reused; repro is never carried over | **CONFIRMED** (by design for repro, README) | `pr-review.js:413-417`; `carry-over.js:10-11` |
| `ARW_SANDBOX_MEMORY`/`CPUS` missing from `ENV_SETTINGS`, `--pids-limit 512` hard-coded, `MAVEN_OPTS` overwritten | **CONFIRMED** | `sandbox.js:69`; `settings.js:73-80` list no memory/CPU entries; `bootstrap.js:497` sets `MAVEN_OPTS` to the repository paths only, so heap size cannot be set that way |
| The full `docker` command line is written to the log | **CONFIRMED, no leak today** | `sandbox.js:119`. No secret is passed to containers now; it becomes a leak only if repository-manager credentials are ever passed as `-e` |
| javac runs with `-proc:none`, so Lombok-generated members are invisible | **CONFIRMED** | `JavaIndex.java:56`. Calls to `getX()` generated by `@Data` do not resolve and fall back to the structural match |
| The boundary-signal cap (30) is global, not per file | **CONFIRMED** | `evidence-pack.js:117`. On a large PR, files late in the diff get no signals, so a lower risk score |
| The simplifier cannot propose multi-file simplifications (interface + single impl) | **CONFIRMED** | `agents/simplifier.md:26-27`: one contiguous block in one file |
| `pmd` fails on Windows because it is started without a shell | **PARTLY** | `execFileSync(cmd, …)` with no shell (`static-evidence.js:22`): a `pmd.bat` is not found as `pmd` (ENOENT), so `available()` is false and PMD is **silently skipped**, not reported as an error |
| Repro rejects MockMvc / WebTestClient tests | **PARTLY** | the test must call a method or type declared in the cited files (`repro.js:451-452`). `@WebMvcTest` + `mockMvc.perform(get(...))` fails it; `standaloneSetup(new OrderController(...))` passes, because a type name followed by `(` counts |
| Repro runs 4-5 cold Maven containers in sequence per P1/P2 cluster | **UNPROVEN** | not checked here |
| Fields, enum constants and records are not changed declarations | **CONFIRMED** | types are indexed with bodies, methods need a body (`impact.js:124-150`); a change outside a method has no enclosing declaration, so it gets no callers, no impact checks and no endpoint search (M1, M2) |
| `eval.js` cannot pass a ticket file, a repositories file or a sequence of pushes | **CONFIRMED** | no such option in `src/lib/eval.js` (grep). Needed for the benchmark's ENT-1 (spec) and ENT-5 (pushes) |
| `github.js` hard-codes `gh` | **PARTLY** | `github.js:11`. `gh` itself honours `GH_HOST`, so GitHub Enterprise Server may work; GitLab and Bitbucket do not |
| Savings figures ("35–55% first run, 70–90% per push", "25–35% of P0 reasoning tokens") | **UNPROVEN** | no measurement behind them; get them from `arw eval yield` and receipts before quoting them |

Effect on the roadmap: R1 gains the sandbox-env fixes (re-prepare when base/head changed or the record is not
READY; mount the worktree root) and `allowTestFailures` for producers not on the BFF's dependency path. R6 gains
content-keyed caller checks (no global `C<n>`, no `risk`/`effort_boost` in `unitKey`), plan patching when files
are added or removed, and an intent evidence that ignores new commits unless their text changed what the PR
claims. Add `eval.js` support for `--ticket`, `ARW_REPOS_FILE` and push sequences before the benchmark.

[Documentation index](README.md)
