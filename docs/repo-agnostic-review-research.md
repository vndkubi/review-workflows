# Design options for reviewing changes across repositories

This research note compares ways to choose context and verify findings
across languages. It records the evidence available in November 2026.
For current behavior, see [Architecture](architecture.md). For measured
results, start with the [study index](README.md#evaluate-a-change-to-arw).
Section numbers in the discussion refer to the
[original improvement plan](https://github.com/vndkubi/review-workflows/blob/32af87c94285084b6e1867ac2e09fee3a918f5ef/docs/review-improvement-plan.md).

> Research of 2026-11-29. Grounded in ARW at `main` (read: `AGENTS.md`, `src/lib/AGENTS.md`,
> `docs/review-improvement-plan.md` of 2026-11-24, headers of `effort.js`, `static-evidence.js`, `discovery.js`,
> `pr-size.js`, `cluster.js`, `semantic.js`, `memory.js`, `related.js`, `impact-checks.js`, `viewpoint-checks.js`,
> `agents/technical-reviewer.md`, `agents/red-team-reviewer.md`, `config/policies/checklist.md`). No code was run.
>
> Evidence tags: **[R]** I read the primary page this session (the part of a long paper I could not read verbatim is
> said so). **[A]** abstract or search-result level only. **[V]** vendor self-report, own metric, not independent.
> **[D]** taken from ARW's own docs or runs, not re-measured here. **[K]** background knowledge, not re-checked this
> session: verify before adopting. **[I]** my inference.

---

## 0. Bottom line

1. **ARW already owns the hard part: a trusted core.** Frozen context, quote checks against `git show`, a repair loop, blind
   verification, honest status, gates. The industrial systems I studied converge on the same shape (generate wide,
   then filter hard). What ARW lacks for generality is not more agents. It is a **seam**: language and repo knowledge
   is baked into the core (`viewpoint-checks.js` triggers are Spring/Django/Celery regexes; `discovery.js` reads
   Maven/Gradle only; the index covers Java and Python), so a Swift, Kotlin, TS or Go change gets text-only review.
2. **More context is not more recall.** On SWE-PRBench every one of 8 models scored lower with richer, AST-built
   context than with the diff alone: about −29% on the unweighted mean of the composite score, −15% to −36% per model
   [R]. Agents with retrieval help on repo-level defects and hurt on diff-local ones (AACR-Bench) [A]. So context must be
   **demand-driven by a check**, per check, in a small budget. Not a bigger shared prompt.
3. **Precision is built from independent filters, not from one smart model.** Bugbot: 8 parallel passes with reordered
   diffs, majority vote, a category filter, a validator, and dedup against earlier comments [V,R]. Atlassian: a
   fine-tuned actionability gate added 15–20 points on the paper's %HAC metric (location-only and location+semantic
   matching; I did not see HAC defined); an LLM factual check added little [R, partly summarized]. BitsAI-CR: a second model that only validates raised
   precision from 54.5% to 67.1% in ablation [A].
4. **Do not threshold on model confidence.** Verbalized confidence on code tasks is systematically miscalibrated [A].
   Use structural confidence instead: independent agreement, validator survival, evidence tier, execution result.
5. **Debate is the weakest multi-agent pattern; voting and blind, evidence-obliged critics are the strongest.**
   Debate often does not beat majority vote and sycophancy collapses it [A]; "structured disagreement" that forces the
   critic to cite contradicting code beat naive agree/disagree on SWE-PRBench (F1 0.457 → 0.533, at about 4.5× the
   tokens) [A, secondary blog]. ARW's red-team charter is already of the good kind.
6. **Tool-found, model-triaged beats model-found for security**, with the caveat that the big numbers come from small,
   self-selected evaluations (§3.3).
7. **Route by risk, but in ARW tier by effort, passes and context, not by model family** (project rule: Luna only,
   other models for comparison baselines). `effort.js` already does one version of this.
8. **Evaluation realism is the binding constraint.** Public benchmarks put good systems at roughly 20–40% on real PRs
   (SWE-PRBench: abstract says 15–31% detection, its Table 8 column runs 0.21–0.31; OpenCodeReview's best SEM-F1 on AACR-Bench 25.1%; CR-Bench-v2 ≈ 33% known-defect detection; SWR-Bench best F1 ≈ 19%) [A/R].
   Vendor leaderboards use different, self-run metrics and cannot be compared with each other [V].
9. **One citation in `review-improvement-plan.md` could not be confirmed.** The "F1 0.066 on real PRs vs 0.847
   synthetic" figure (arXiv 2606.15689, "Bigger isn't always better") returned no match in two searches. The
   direction is supported by the benchmarks above; do not quote the numbers until someone opens the paper.

---

## 1. Pillar 1: core vs adapter

### 1.1 How production systems draw the line

| System | What is generic | What is repo/language specific | Source |
|---|---|---|---|
| CodeRabbit | cloned sandbox, per-review code graph, LLM judge | 40+ bundled linters/SAST run zero-config, ast-grep rules (tree-sitter), path/AST-scoped instructions, indexed issues and PRs | [A,V] docs.coderabbit.ai, blog |
| Cursor Bugbot | agent loop with tools; validator and filters | "Bugbot rules" for codebase invariants; learned rules from reactions (110k repos, 44k rules) | [R,V] cursor.com/blog |
| Atlassian RovoDev | generate → factual filter → actionability gate | Jira/PR context; actionability model trained on 50k of its own comments | [R] arXiv 2601.01129 |
| ByteDance BitsAI-CR | RuleChecker → ReviewFilter | 219-rule taxonomy per language; fine-tuned per stage | [A] arXiv 2501.15134 |
| Anthropic Code Review | parallel agents, verification, severity rank; effort scales with PR size | none published | [R,V] claude.com/blog/code-review |
| OpenCodeReview (Alibaba et al.) | deterministic file filter, rule dispatch, bounded tools, separate reflector | four-tier rule files (ad-hoc > project > user > built-in) | [R abstract; body summarized] arXiv 2608.09290 |

The pattern: **a small generic orchestration core, bounded generic tools, and repo knowledge supplied as data
(rules, profile, linters), never as code paths in the core.** OpenCodeReview's headline is a good proxy for the
value of determinism: 5–15× fewer tokens than Claude Code/Codex on AACR-Bench, SEM-F1 25.1% vs 11.6% on the same
model, with the gain coming from precision (33.9% vs 7.2%) while recall was lower (20.0% vs 28.9%) [summary-level
figures; two baselines only; authors list non-determinism and one benchmark as limits].

### 1.2 The seam for ARW

ARW's invariant "models never decide validity" gives the rule for what an adapter may do: **an adapter produces
leads, triggers and facts. It never produces findings.** Every adapter output then passes the same quote check,
cluster, red-team and gate path as model output.

```
Core (trusted, language-blind)           Profile (data, auto-discovered, evidence-bearing)
  freeze, repair loop, quote check         topology, languages, build graph, contract files,
  planner, router, red-team, cluster       risk surfaces, available tools, DECLARED/INFERRED/UNKNOWN
  gates, status, eval                              |
        ^                                          v
        |  Lead[] / Signal[] / Edge[] / Contract[]   Adapter packs (hashed with the tool digest)
        +------------------------------------------  detect() · leads() · signals() · index() · contract()
```

Adapter capability contract (each method optional, each declares `needs_build`, `needs_network`, `timeout`):

| Method | Returns | Replaces today |
|---|---|---|
| `detect(profile)` | applies / not, with evidence | implicit "is it Java/Python" tests |
| `leads(checkout, base, head, files)` | `{path,line,rule,msg,tool,kind: deterministic\|heuristic}` | `static-evidence.js` built-ins (ruff, semgrep, PMD) |
| `signals(file, addedLines)` | viewpoint triggers and the line that triggers them | the regex constants `TX`, `WRITE`, `OUTBOUND`, `ENTRY`, `CONSUMER`... in `viewpoint-checks.js` |
| `index(files)` | symbols and edges tagged with an engine tier (§2.3) | `impact.js` / `java-ast.js` / `JavaIndex.java` |
| `contract(base, head)` | breaking-change records with consumer hints | not present (docs §10 plans it for Java and OpenAPI) |

Keep adapters **inside ARW** (hashed, versioned, reviewed), not in the reviewed repo: this matches "workers never
take instructions from the checkout" in `src/lib/AGENTS.md`. A per-repo override file may only choose and
parameterize adapters (like `config/projects/<owner>/<name>/`), never add executable code.

### 1.3 Auto-discovery: what a no-config profile can read in one `git cat-file --batch`

`discovery.js` already has the right vocabulary (DECLARED / INFERRED / UNKNOWN, every signal carries path and line) and
the right method (git objects, nothing executed). Generalize the *inputs*, keep the method.

| Question | Signals (cheap, from git objects) | Notes |
|---|---|---|
| Languages and units | extension histogram; manifests: `pom.xml`, `settings.gradle(.kts)`, `package.json` workspaces, `pnpm-workspace.yaml`, `nx.json`, `turbo.json`, `WORKSPACE`/`MODULE.bazel`, `go.mod`/`go.work`, `Cargo.toml` workspace, `pyproject.toml`, `Package.swift`, `*.xcodeproj`, `Podfile`, `AndroidManifest.xml` | [K] |
| Topology | monorepo vs single: count of independent manifests; path ownership (`CODEOWNERS`); generated-code dirs | affected-target graph from the build tool is the language-agnostic slicing primitive [I] |
| Contracts | `openapi*.y(a)ml`, `swagger*`, `*.proto`, `buf.yaml`, `*.graphql`, `asyncapi*`, `*.avsc`, Pact files, `schema-registry` config, generated-client dirs | each hit selects a contract adapter |
| External calls | HTTP client libs and base URLs, Feign/Retrofit/OkHttp/axios/fetch/URLSession, gRPC stubs, queue clients | feeds the risk map and outbound viewpoints |
| Risk surfaces | auth/authz middleware, ORM and raw SQL, migrations, serializers, feature-flag SDKs, payment/PII path words (`RISKY_PATH` in `pr-size.js` is the seed) | per-file score today; make it per-surface |
| Tools on host | `--version` probes (already `available()` in `static-evidence.js`), lockfiles, linter configs in repo (read, never executed) | tool absence is a *gap* line in the report |
| Consumers | `related` repos from `repos.json` (have), generated clients, mobile min-supported-version (docs §10.4) | unknown consumer ⇒ gap, not "safe" |

Emit one `profile.json` per (repo, sha), frozen into the context, shown in the report header and diffable between
runs. Every UNKNOWN is a visible gap, in line with "work dropped is a gap in the report".

### 1.4 Stress-archetype matrix (what changes, what must not)

| Archetype | Dominant defect classes | Profile signals that select the pack | Context that matters most | Deterministic leads | Archetype checklist pack (data) |
|---|---|---|---|---|---|
| 1. Multi-module backend/BFF on shared libs (Java/Maven) | transactions, timeouts and retries on outbound calls, DTO/contract drift, wrong shared-lib version semantics | `pom.xml` + BOM + `spring-*`, Feign/RestTemplate | shared lib **at the pinned version** (`related.js` has this), generated client, interface of the lib (jar/`javap`) when source is absent [K] | japicmp/revapi on lib bumps, OpenAPI diff, PMD, Semgrep | CK-TX, CK-ER, CK-CP (have) |
| 2. Polyglot monorepo with native mobile | old clients still running; enum/default-value and null handling across languages; flag polarity; serialization | multiple manifests, `Package.swift`/Gradle Android, proto/OpenAPI | affected-target graph; consumer field usage at the **oldest supported** release tag | `buf breaking`, `oasdiff`, Kotlin binary-compat validator, Swift API digester [K] | backward-compat items "client vN still correct?" |
| 3. Event-driven microservices | idempotency, ordering, at-least-once, schema evolution, outbox/dual write, hidden consumers | queue SDKs, AsyncAPI/Avro/registry config | producer↔consumer join by topic/subject; schema compatibility mode | registry compatibility check, AsyncAPI diff | CK-CC-1, new CK-EV-* (outbox, DLQ, poison message, ordering key) |
| 4. Core library/SDK | public API stability, binary/source compat, concurrency, perf regressions | `lib` packaging, `public` surface, semver tags | public-API surface diff, deprecations, perf-sensitive call sites | API-diff tools per language, regex-complexity checks (`CK-PF-1` have) | semver rules, thread-safety, allocation in hot paths |

What stays in the core for all four: freeze, quote check, units, red-team, repair, gates, status. Everything in the
other columns is data or an adapter.

---

## 2. Pillar 2: context slicing without full builds

### 2.1 What the evidence says

- **More context can hurt.** SWE-PRBench (350 PRs, 100-PR evaluation sample, GPT-5.2 judge at temperature 0) keeps
  the budget nearly constant (2,000 → 2,500 tokens) and still sees A→C drops: Sonnet 4.6 0.190→0.122, DeepSeek V3
  0.181→0.118, Haiku 4.5 0.172→0.126; all 8 models lower at C than at A. The authors rule out token volume and
  blame models failing to integrate flat context next to the diff (hypothesis, untested; they name changed-line
  markers and interleaved annotation as future work). Judge limits: one cross-judge check (κ 0.616 on 127
  comments), judge-family bias "cannot be excluded" [R].
- **Retrieval helps exactly where the defect is repo-level.** AACR-Bench tags each of 1,505 comments with the context
  it needs: 754 diff-only, 518 file-level, 233 repo-level. Non-agent methods lose recall as required context grows;
  agent frameworks do better at repo-level and worse at diff-local issues [A, alphaxiv overview].
- **Context that explains intent beats code context.** Atlassian: adding the PR's own comments and a similar past
  issue's diff lifted online resolution 31.9% → 41.9% (external, 875 vs 7,777 runs) at +24% input tokens; cross-repo
  retrieval raised coverage 11.3% with no significant quality gain and was dropped [R, blog; vendor-run]. The offline
  precision/recall gains (+39.8%/+33.5%) were not significant (p=0.17/0.21).
- **History is a cheap, language-blind context source.** Adding similar co-change context to neighboring code gave
  +10.85 points refinement exact match on 1,438 Go review instances (28.00%); the metric is a proxy for useful
  comments, one language [A].
- **Bounded tools beat open shells.** OpenCodeReview caps tool output (file read 500 lines, search 100 matches), bounds
  the loop (30 iterations) and compresses context at 60%/80% thresholds [summary]. Cursor moved from static to
  dynamic context discovery and says tool design had an outsized effect [R,V].
- **Context rot is general.** Chroma's July 2025 study across 18 models: reliability drops as input grows even on
  simple tasks; distractors hurt more as semantic similarity to the target falls [A, primary page not opened].
- **Embeddings are not the default for code.** Claude Code and Cline navigate with grep/glob/reads; stated reasons are
  staleness, chunking that tears logic apart, and exact-symbol queries [A, secondary; no primary source]. CodeRabbit
  builds a structural graph per review rather than retrieving by similarity [A]. Embeddings remain plausible for
  "similar past issue/PR" (Atlassian's case), not for "who calls this".

### 2.2 Technique ranking by recall per token, host-only

| Technique | Needs build? | Languages | Recall per token (for review) | Failure mode |
|---|---|---|---|---|
| **Check-driven slice** (ARW viewpoint/caller checks: the check names the line, the runtime fetches caller/definition/test) | no | any with an adapter | **highest**: each token answers a question already asked | blind spots = checks nobody wrote |
| Test↔code pairing (name/import convention, then per-test coverage if allowed) | no (L1), yes (L2) | any | high for "is this behaviour pinned" | convention misses |
| Changed-symbol neighbors from a tree-sitter structural index, ranked (Aider-style personalized PageRank seeded by changed symbols, signature-only output, binary-searched to a token budget) [A, secondary] | no | ~all (via `tags.scm`) | high for orientation, low precision for "exact caller" | name collisions, dynamic dispatch |
| Co-change / hotspot from `git log` | no | any | medium, cheap; good at "B usually changes with A" | noisy on mass refactors, needs tangled-commit filter |
| PR/ticket/commit text and prior review comments on the touched files | no | any | medium-high (Atlassian) | stale or hostile text: data, never instructions |
| Contract diff (OpenAPI/proto/GraphQL/registry/API-surface) | no | per contract | very high for consumer breakage, zero for logic | only the declared surface |
| Compiler-assisted resolution (`javac` today; `tsc --noEmit`, `go list`/`go vet`, `kotlinc` where present) | partly (needs deps) | per toolchain | high precision when it works | falls back to text; must be tagged |
| SCIP/LSIF/LSP precise index | **yes** (indexers resolve via the build) [K] | per indexer | highest precision | breaks on the repos that matter (private deps, generated code); keep optional |
| Embedding RAG over code chunks | no | any | low for symbol questions | stale, tears logic, exact-name misses |
| GitHub stack-graphs | no | few | n/a | repository archived Sep 2025: do not build on it [A] |

### 2.3 Engine tiers with honest confidence

Keep what `impact-checks.js` already does (only resolved edges are *asked*; name-only edges are *shown*) and
generalize it as an engine ladder, recorded per edge and in the manifest:

| Tier | Engine | Edge confidence | Used for |
|---|---|---|---|
| T0 | git + text search | `name` | show only |
| T1 | tree-sitter structural index (WASM build avoids a native toolchain [K]) | `structural` | ask when unambiguous within a package |
| T2 | compiler/type-checker where the toolchain exists on the host | `typed`/`resolved` | ask |
| T3 | SCIP/LSP, only when the project already builds | `precise` | ask, prefer over T1/T2 |
| X | config joins (route string, topic, bean name, DI binding) | `config` | ask |

Each unresolved edge is `unknown` with a reason (DI, reflection, dynamic import) and appears in the report as a gap.
`docs/review-improvement-plan.md §13` (I0 no silent caps, I1 incremental by sha, I2 TS/JS, I3 co-change) is already
the right sequence; this ladder adds "tier tag" and "per-language adapter".

### 2.4 Keeping context fresh in large PRs and cross-repo reads

1. **One question, one packet.** Each check gets its own packet: the changed lines, the artifact answering the check,
   and nothing else. Do not give every unit the whole evidence pack. [I, from SWE-PRBench + Atlassian]
2. **Order and mark.** Put the question and the changed lines last and adjacent; mark changed vs unchanged lines
   inside the context. This is the untested remedy the SWE-PRBench authors name; run it as an A/B on ARW's own
   suite before believing it. [I]
3. **Budget in rank order, and list what was dropped by name** (ARW invariant). Never let the model discover the
   truncation.
4. **Cross-repo: read the interface, not the repo.** Pin the dependency version (ARW `related.js` freezes a sha),
   read the public surface first (API-extractor/`javap`/`.d.ts`/`.pyi`/`.swiftinterface` [K]), and descend into
   source only for the symbol a check names. Atlassian's cross-repo experiment found no quality gain for retrieval by
   similarity [R]; resolved, typed edges are the cross-repo mechanism that has a chance.
5. **Isolate per unit and rejoin by structure.** Per-unit isolation keeps context short; the runtime (not a model)
   merges via `cluster.js`/`semantic.js`.
6. **Bound every tool output** (lines, matches, seconds) as OpenCodeReview does; an unbounded shell is where token
   blow-up (Claude Code 2–5.7M tokens per sample vs 0.35–0.74M in that paper [summary]) comes from.

---

## 3. Pillar 3: reasoning and verification

### 3.1 Single pass vs specialized passes

| Evidence | Reading |
|---|---|
| SWR-Bench (1,000 verified PRs): run-to-run and model-to-model instability; aggregating several independent reviews raised F1 by up to 43.67% (unclear if relative); best single F1 ≈ 19% [A] | Variance is large; independent samples recover recall |
| Bugbot: 8 passes with randomly reordered diffs + majority vote were among the earliest big wins; the agentic redesign was "the largest single gain" and then prompts had to be made *more* aggressive [R,V] | Diversity by order, then agentic exploration; precision handled downstream |
| Anthropic Code Review: parallel agents + a verification step + severity rank; effort scales with PR size; "<1% marked incorrect" [R,V] | Same shape; the claim is unaudited |
| CR-Bench: Reflexion-style iteration raised recall (27.0→32.8%) and cut usefulness/SNR (83.6%→66.1%, 5.1→2.0) in one reported summary [A, third-party summary] | Recall bought by iteration is paid for in noise unless a filter follows |
| ARW run `repeat3b`: recall 37%/55.6%/40.7% across three passes; union 55.6% [D] | Same phenomenon on ARW's own data |

**Recommendation.** Split passes by *failure class with a deterministic trigger* (what `viewpoint-checks.js` does:
transaction, money, time, null, order, contract...), not by persona ("security agent", "performance agent"). A persona
without a trigger has no obligation to produce evidence and no way to be audited. Add **diversity ensembles only on
the riskiest unit** (already `markBoost`): same job, reordered diff or different lens, runtime clustering, vote count
as one input to confidence (ARW's `cluster.js` already treats votes as corroboration).

### 3.2 Hypothesis-driven review and blind verification

- Keep the obligation in `technical-reviewer.md`: a defect needs a constructed failure (inputs, sequence), else it is
  a HYPOTHESIS capped at P3/P4. This is the cheapest anti-hallucination device in the repo.
- Keep the **blind critic**: it sees the claim and the code, not the reviewer's reasoning, and must cite code
  (FINDING_WITHDRAWN needs file:line). The literature agrees on the mechanism: structured disagreement requiring
  evidence outperformed plain agree/disagree and avoided "false consensus" [A, secondary]; sycophancy drives
  debate collapse and debate rarely beats majority voting [A]; a weak model in a debate with a strong one can drag the
  outcome down [A].
- OpenCodeReview's reflector sees only the diff, never the agent's exploration, and may only *remove* comments [summary].
  That is a design variant worth testing against ARW's red team: a **filter-only verifier** (cannot add, cannot
  rewrite) is cheaper and cannot introduce new hallucinations. [I]
- **Do not let a model grade "does the code satisfy the requirement" as pass/fail.** ARW's doc §9 cites an
  overcorrection result (arXiv 2603.00539) [D, not re-read here; the paper does exist and studies LLM code reviewers
  with a mitigation analysis [A]]. Convert claims into something that can run or be quoted, otherwise return
  `cannot_determine`.
- **Execution is the strongest verifier and the most host-friendly one when the claim is narrow.** Two-sided
  oracles (PatchGuru, Testora in ARW's doc §9: precision 0.62, ~$0.07/PR for PatchGuru [D, not re-read]) generalize
  "red on head" to "red on head, green on base or on `fix.tobe`".

### 3.3 Tool-found, model-triaged

| Result | Number | Caveat |
|---|---|---|
| SAST-Genius (Semgrep + fine-tuned LLM) | precision 89.5% vs Semgrep 35.7% and GPT-4 alone 65.5%; FP 225 → 20 [A] | curated 25-project set, preliminary |
| QASecClaw (Semgrep → filter agent with code context) | FP −88.6%, recall −3.1% [A] | small evaluation |
| Agent comparison filtering CodeQL alerts (Aider, OpenHands, SWE-agent) | up to 93.3% FP identification [A] | depends on agent, backbone, category, cost |
| IRIS (LLM-inferred taint specs into CodeQL), ICLR 2025 | 55 of 120 CWE-Bench-Java vulns vs CodeQL 27; false discovery rate only 5.2 points better [A, versions differ] | LLM helps *recall* via specs; triage is the precision lever |

Design consequences: (a) give every adapter lead the same triage job ("reachable? does the input arrive? quote the
path"), (b) a lead the triage drops stays in the report as "triaged out, reason" (ARW rule: nothing disappears
silently), (c) measure recall loss from triage explicitly: the 3.1% above is the number to beat, and it was not
reported in every study.

### 3.4 Model tiers

Cheap/fast tier is right for: anchor/quote resolution, dedupe, summaries, category filtering, relevance gating,
first-pass triage of tool leads. Heavy tier is right for: hypothesis generation on the riskiest unit, blind
verification of P1/P2, execution-oracle synthesis. ARW's measurement already says part of this: synthesis at low is
enough; red team at max cost 4× and never withdrew more than at high; free review of the whole PR finds most at
max [D, comments in `effort.js`]. Atlassian runs its factual filter on a small model and its actionability gate on
a ModernBERT classifier [R], so "cheap" can be a classifier, not an LLM, once there are labels.

---

## 4. Pillar 4: precision, noise, severity, routing

### 4.1 A precision stack, ordered cheapest first

| Layer | What it removes | ARW today | Gap |
|---|---|---|---|
| 0. Scope | findings outside the diff or on pre-existing code | planned `pre_existing` kind (`FB1`) | build it: prove line exists at base via `git show base:path` |
| 1. Anchor and quote | hallucinated locations | done (`validate.js`, F1 anchors) | keep; count as a metric |
| 2. Category/style filter | nitpicks, docs, naming | charters forbid; P4 test-gap still dominated sentry-5 (17 of 28–40 findings) [D] | runtime filter by `category`, aggregated per feature |
| 3. Dedup by claim + code anchor | duplicate and near-duplicate findings | `cluster.js` + `semantic.js` (deterministic, offline) | extend anchor with enclosing symbol across languages (adapter `index`) |
| 4. Blind verification | claims defended by code elsewhere | red-team (rebuttal); 26/40 `not_challenged` on sentry-5 [D] | challenge every ≥P3 finding, cluster first to keep cost flat |
| 5. Execution evidence | claims that do not reproduce | repro "red on head" | two-sided |
| 6. Learned suppression | repeated rejected patterns | `memory.js` (rejected findings, minor only, verdict untouched) | candidate → active → disabled lifecycle like Bugbot's learned rules [R,V], per repo, shown to the user |
| 7. Actionability gate | vague, non-actionable | none | train a small classifier on ARW's own accepted/dropped labels after enough labels (Atlassian trained on 50k [R]); until then rule-based |

### 4.2 Confidence and severity

- **Never gate on verbalized confidence.** A 2026 study of security calibration reports systematic overconfidence and
  measures a "false trust" rate (high-confidence output slipping past a confidence gate); an earlier code-generation
  study found ECE from 0.09 to 0.73 across settings [A]. Token probabilities were worse still in the first study [A].
- Use **structural confidence** and publish the rule, so people can predict it:

  | Evidence tier | Meaning | May carry |
  |---|---|---|
  | E0 model claim only | quote not matched | nothing: dropped |
  | E1 quote matches | exists | ≤P3 |
  | E2 survived blind critic **and** independent vote ≥2 or a tool lead agrees | corroborated | ≤P2 |
  | E3 executed red on head / contract diff breaking | proven | P1/P2 |
  | E4 human kept it | acceptance | feeds labels |

  ARW has most of this; the missing piece is **vote count and tool-lead agreement as explicit inputs**.
- Calibrate **empirically**, per repo family, once there are labeled outcomes: isotonic or Platt scaling on the
  tier features, report "P1/P2 kept ≥ X%" as an operating target (ARW's own P5 target: ≥60% kept, <20% dropped as
  wrong). Do not calibrate before ~100 labeled findings per archetype. [I]

### 4.3 Routing by PR risk

Industrial practice: Anthropic scales agent count and depth with PR size [R,V]; Bugbot reports being "3× faster, 22% cheaper, 10% more bugs" after its June 2026
update (title only, post not read) [A]; generic routing papers report large savings (FrugalGPT up to 98% cost cut at
matched accuracy on its benchmark; RouteLLM >40% on MT-Bench) but routing quality depends on the quality estimate and degrades under distribution
shift [A]. Prefer **cascades that verify the answer** over routers that predict the model [A, Stanford review post].

Proposed router inputs, all deterministic and already partly in ARW: diff size and spread (`pr-size.js`), risk
surfaces touched (profile), contract change present, hot files (co-change/hotspot), tests touched or not, number of
resolved callers, whether a lead from a tool exists, requirement risk class (money/security/data from
`classifyRisk`). Router outputs, in order of cost: **(a)** which checks run, **(b)** effort per unit, **(c)** number of
diversity passes, **(d)** whether a two-sided oracle is attempted, **(e)** whether the heavy verifier runs. Required
checks stay uncapped (project rule: quality before cost); the router only decides depth, and any skipped depth is
reported as a gap.

Cost anchors: Anthropic reports $15–25 and ~20 minutes per review [R,V]; OpenCodeReview ~0.35–0.74M tokens per PR vs
2–5.7M for open agents [summary]; ARW sentry-5 used 251 of 500 calls on one PR [D]. Track **tokens, calls and seconds
per verified finding**, not per PR.

---

## 5. Pillar 5: a compact cross-repo evaluation suite

### 5.1 Why the design matters

- Benchmarks built from real PRs score systems at roughly 15–40%; synthetic sets score far higher (direction
  consistent across SWE-PRBench, AACR-Bench, SWR-Bench, c-CRAB, CR-Bench-v2; the specific 0.066 vs 0.847 figure is
  unconfirmed, see §0.9).
- Vendor numbers use incompatible metrics: Greptile "bug catch rate 82% (41/50)" on its own 50-bug set with false
  positives excluded from that headline [V]; Cursor "resolution rate 78%" judged by an LLM at merge time [V,R].
  Neither measures recall of known defects; neither is audited.
- ARW's own diagnostics (docs §7.2): hunk-level labels reward scattered findings; keyword labels punish rephrasing;
  three-run noise was ±10–15 points on 6 cases [D]. **Fix the ruler first.**
- Judges are biased: authority cues push judges to call wrong code correct, and having the judge write tests first did
  not remove it [A, Moon et al.]; prompt-level mitigations (warn about bias, self-critique) matched a fine-tuned
  detector in a general (non-code) study [A]; SWE-PRBench's own cross-judge agreement was κ 0.616 [R].

### 5.2 Suite shape (about 60 cases, three kinds, four archetypes)

| Kind | Per archetype | Source | What it measures | Notes |
|---|---|---|---|---|
| **Real-defect PRs** | 6 | revert/hotfix links, SZZ-style bug-introducing commits, incidents (ARW's `source.kind: szz`), post-model-cutoff where possible | recall, per defect | label **defects, not hunks**; list anchors and a prose description; two people confirm |
| **Seeded-defect PRs** | 5 | mutation of real merged PRs: flip a comparison, drop a null check, drop `@Transactional`, drop an authz check, rename a JSON key on one side, remove a field a client reads, change an enum default | per-viewpoint recall, cheap, no human labels, uncontaminated | `scenarios-k1-k2` has `mutate.js` [D]; take mutations from the checklist, not from what ARW already catches |
| **Clean PRs** | 4 | merged PRs with no later fix and no review defect | **false-positive rate**, SNR | the only way to measure precision honestly; label each finding true / false / true-but-unimportant |
| Cross-repo contract cases | 2–3 of the real/seeded | backend change that breaks a BFF, mobile client or consumer | cross-repo recall | needs a fixture with BFF/mobile repo at a pinned tag |

Stratify each case by the context it needs (diff-only, whole-file, repo-wide, cross-repo), as AACR-Bench does, so a
recall change can be attributed to the slice that moved.

Sizing arithmetic (unpaired): a recall estimate near 50% has a 95% interval of about ±15 points at 40 defects
(1.96·√(0.25/40)); paired comparison on the same cases and `--repeat 3` tightens it, but treat 40 defects per
archetype as the floor for claims at the 10–15 point level, and use McNemar/bootstrap in `eval-stats.js` (exists).

### 5.3 Metrics (report all, headline none)

Defect recall; precision **with denominator** (labeled / unlabeled, range as ARW does); SNR (kept ÷ dropped);
acceptance rate on real PRs (kept ÷ posted, the Bugbot/Atlassian "resolution" family, defined the same way each time);
`not_challenged` share; gap count; tokens, calls, wall time per PR and per verified finding; run-to-run SD.

### 5.4 Judge protocol

1. **Deterministic match first** (path, line overlap with anchor, enclosing symbol, keyword anchors); only unresolved
   pairs go to an LLM judge.
2. Judge from a **different model family** than the reviewer; ARW pins the reviewer to Luna, so use the judge only
   for matching and never for "is it a real bug" (humans label that on a sampled slice).
3. Randomize order, hide the source, freeze the judge prompt hash in the run, report cross-judge κ on a 10–20%
   sample, and bias-test with a few adversarial cases (authority claims in the comment text).
4. Never let the judge see the finding's own justification when deciding whether it matches a ground-truth defect.
5. Humans label a stratified 20% and **the rest of the headline numbers carry a range**.
6. Re-run **every** suite change `--repeat 3`; ship only changes that clear the noise (ARW's rule: 10–15 points on 6
   cases; recompute for the new size).

---

## 6. Trade-off table

Ratings are relative (H/M/L); ↑ helps, ↓ hurts. Evidence tag in brackets. "Cost" is token and latency.

| Technique | Generalizability | Recall impact | Precision impact | Token/latency cost | Complexity |
|---|---|---|---|---|---|
| Auto repo profile from manifests/contract files | H | ↑ M (selects checks) | ↑ L | ~0 | L [I,D] |
| Check-driven slicing (viewpoint/caller packets) | H once signals are adapters | ↑↑ | ↑ | L–M | M [D] |
| Tree-sitter structural index + ranked repo map | H (130+ grammars via tags) [A] | ↑ M | ↓ L (name collisions) | L | M |
| Compiler-assisted resolution (javac, tsc, go) | M (needs toolchain/deps) | ↑ M | ↑↑ | L | M–H |
| SCIP/LSIF/LSP precise index | L–M (needs build) [K] | ↑ M | ↑↑ | L | H |
| Build-tool affected-target graph (Nx/Bazel/Gradle/Turbo) | M–H [K] | ↑ M | ↑ M | L | M |
| Git co-change/hotspot | H | ↑ L–M [A] | ↑ L | ~0 | L |
| Test↔code pairing | H | ↑ M | ↑ L | L | L–M |
| Contract diff (oasdiff, buf, registry, API surface) | M (per contract) | ↑↑ for consumer breakage | ↑↑ (deterministic) | ~0 | L–M each |
| Embedding RAG over code chunks | H | ↑ L for symbols | ↓ | M, plus index upkeep | M–H |
| Bounded agentic tool exploration | H | ↑↑ at repo-level, ↓ diff-local [A] | ↓ M if unfiltered | H unless capped (5–15× spread) [summary] | M |
| Single-pass multi-aspect prompt | H | ↓ (attention diffusion; unstable) [A] | ↓ | L | L |
| Specialized passes by failure class + trigger | M (triggers are per-language) | ↑ | ↑ (auditable) | M | M |
| Diversity ensemble (reordered/lens) + vote | H | ↑↑ (SWR-Bench, Bugbot) [A,R] | ↑ (votes = corroboration) | M–H, bounded to riskiest unit | L–M |
| Free multi-agent debate | H | ↔ | ↓ (sycophancy, false consensus) [A] | H (≈4.5× tokens) [A] | M |
| Blind evidence-obliged critic / filter-only verifier | H | ↓ small | ↑↑ | M | L |
| SAST/linter lead → LLM triage | M (per tool/language) | ↔ (IRIS-style spec inference ↑) | ↑↑ (FP −88% to −93%, small studies) [A] | L–M | M |
| Two-sided execution oracle | L–M (needs runnable tests on host) | ↑ for behavioural drift | ↑↑↑ | H | H |
| Learned suppression from feedback | H | ↓ small | ↑ over time [V] | ~0 | M (needs UI) |
| Small actionability classifier | H after labels | ↓ small | ↑ (+15–20 pts on the paper's %HAC metric, one company) [R] | ~0 at inference | M |
| Threshold on verbalized confidence | H | ↓ | ↔ or ↓ (miscalibrated) [A] | ~0 | L |
| Risk-based effort tiering | H | ↔ | ↔ | ↓↓ | M |
| Cascade with answer verification | H | ↔ | ↔ | ↓ (savings depend on escalation rate) [A] | M |

---

## 7. Anti-patterns

1. **"One analyzer for all languages" that flattens code to text.** Framework contracts (a DRF endpoint must return
   `Response`, Spring proxy semantics, Android lifecycle) are where the missed ARW defects lived [D, §7.3]. Abstract the
   *interface* (profile, leads, signals, edges), keep each adapter deep.
2. **Per-repo hardcoding in the core.** The opposite failure. Repo specifics are data (`config/projects/…`) selecting
   adapters, never a branch in `src/lib`.
3. **More context in one prompt as the answer to a miss.** SWE-PRBench and context-rot data say it lowers scores; add
   a check or a packet, not text [R,A].
4. **Naive embedding search for symbol questions.** Stale, chunk-torn, and wrong for exact names. It is acceptable for
   "similar past change" only [A].
5. **Free-form multi-agent debate or "consensus" among reviewers.** Debate ≤ voting in several studies, sycophancy
   collapses disagreement, false consensus is a named failure mode, tokens ≈ 4.5× [A].
6. **Persona agents with no trigger and no evidence obligation** (a "security agent" that may say anything). Use
   viewpoints with quotes, as ARW does.
7. **Thresholds on verbalized confidence or on a model's own severity.** Miscalibrated [A]; use evidence tiers.
8. **Raising recall by iterating without a downstream filter.** CR-Bench shows SNR falling when recall rises by
   reflection [A, third-party summary]; ARW saw 17 P4 "missing test" findings in one PR [D].
9. **Treating vendor leaderboards as evidence.** Different metrics (catch rate vs resolution rate), self-run,
   self-judged, FP excluded from headlines [V].
10. **LLM judge as the sole arbiter**, same family as the reviewer, no cross-check, no bias probes (§5.4).
11. **Hunk-level or keyword-only ground truth** (ARW §7.2): measures the ruler.
12. **Silent caps** (ARW §13.1: 6,000-file index cut). Every cap is a reported gap.
13. **Letting the checkout instruct the worker** (repo `AGENTS.md`, skills, ticket text as commands). ARW isolates
    this already; every new adapter must keep it.
14. **Requiring a full build or Docker for the review to be useful.** Make builds an optional tier (T3), and say what
    was skipped.
15. **Building on archived or single-vendor infrastructure** (stack-graphs archived Sep 2025 [A]; Semgrep CE vs
    OpenGrep split over rules licensing and cross-file taint [A]): pin the engine and keep the rulepack in-repo.

---

## 8. Prioritized roadmap

Each item should enter the suite as: failing case first (`incident-to-regression`), expected number, then ship only
if it clears noise. Tool-digest changes (anything under `src/lib` or `src/cli`) make older contexts stale; say so in
the commit body.

### Tier 1: quick wins (days, little or no schema change, mostly measurement)

| # | Item | Why | Expected signal |
|---|---|---|---|
| Q1 | **Suite v0**: defect-level labels, clean-PR set, seeded mutations, SNR and cost-per-verified-finding in `arw eval`, `--repeat 3` default | Everything below needs a ruler (§5; plan Step A) | stable recall interval; first false-positive rate |
| Q2 | **`profile.json` v0** from existing `discovery.js` + extension histogram + contract-file and tool detection, read-only, shown in the report header | Makes the archetype visible; zero behaviour change | profile correct on 4 archetype fixtures |
| Q3 | **No silent caps** (plan I0), plus "tools not available" and "consumer unknown" as gap lines | Honest status in non-Java repos | gap list non-empty on a TS repo |
| Q4 | **Context hygiene A/B**: changed-line markers, question last, per-check packets, bounded tool output | SWE-PRBench hypothesis; cheap to test | recall ≥ baseline at fewer tokens |
| Q5 | **Diversity ensemble on the riskiest unit only** (reordered diff or alternate lens, ×2–3, cluster, votes as evidence) (plan B4) | SWR-Bench, Bugbot | union recall up by more than noise at < +25% cost |
| Q6 | **Audit confidence use**: assert nothing gates on model-stated confidence; add vote count and lead agreement to the evidence tier | §4.2 | no regression in precision range |
| Q7 | **Runtime category filter and per-feature P4 grouping**, challenge every ≥P3 after clustering (plan B5) | 26/40 not challenged; 17 P4 noise | `not_challenged` → 0, P4 volume down |

### Tier 2: structural core upgrades (weeks, schema or tool-digest changes)

| # | Item | Notes |
|---|---|---|
| S1 | **Adapter contract** (§1.2) and extraction of the Java/Python signal regexes from `viewpoint-checks.js`, `impact.js`, `static-evidence.js` into `packs/java`, `packs/python` with **no behaviour change** (test: identical frozen outputs) | Prerequisite for any other language; the refactor is the risk, the golden test is the guard |
| S2 | **Engine ladder with tier tags** and an incremental index keyed by sha (plan I1); T1 tree-sitter structural pack for TS/JS, Kotlin, Go, Swift | Edge confidence drives asked vs shown |
| S3 | **Check-driven evidence packets** + ranked repo-map for `orphan`/`hunt` units | Context budget per check, dropped items named |
| S4 | **Lead → triage handoff for every adapter** (generalizes SEC2): reachability question, quote, "triaged out" remains visible | Measure recall loss from triage |
| S5 | **Two-sided oracle** for contract and behaviour claims where the host can run the tests (plan P1/RQ4/MR5) | Highest precision lift; host-only gate: only if tests run without Docker, else gap |
| S6 | **Evidence-tier confidence** with votes + leads, and a **learned-suppression lifecycle** (candidate → active → disabled) extending `memory.js`, per repo, user-visible | Never changes the frozen verdict |
| S7 | **Risk router v2**: deterministic features → checks, effort, passes, oracle attempt, heavy verifier | Depth only; skipped depth is a gap; stays on Luna |
| S8 | **Pinned-version cross-repo reads** completed (plan MR1, MR4) with quotes `repo@sha:path:line` validated | Atlassian found cross-repo similarity useless; resolved edges are the way |

### Tier 3: pluggable adapter extensions (per-ecosystem, independent, ship as ready)

| Group | Adapters |
|---|---|
| Contracts | OpenAPI (`oasdiff`), protobuf (`buf breaking`), GraphQL (graphql-inspector), schema registry / AsyncAPI compatibility, `japicmp`/`revapi`, TS API extractor, Kotlin binary-compatibility validator, Swift API digester, Python `griffe` [K for all tool names; confirm features and licenses before adoption] |
| Build graphs | Maven/Gradle (have), npm/pnpm workspaces, Nx/Turbo, Bazel, Go modules, Cargo, SwiftPM/Xcode, Gradle-Android |
| Static leads | Semgrep or OpenGrep rulepack shipped in ARW (`config/semgrep/`), gitleaks-style secret scan, `osv-scanner` on manifest changes, ruff, ESLint, golangci-lint, detekt, SwiftLint, PMD (have) |
| Runtime edges | topic/route/queue joins (Kafka, Rabbit, SQS, Celery), DI bindings (Spring, Guice, Dagger), feature-flag stores |
| Archetype packs (data, not code) | mobile backward-compat, event idempotency/outbox, SDK API stability, BFF aggregation |

Exit criterion for every Tier 3 adapter: it beats "adapter absent" on its archetype's slice of the suite, by more than
the noise, at no more than the agreed token cost, with zero silent failure modes (absent tool = reported gap).

### How this maps onto `docs/review-improvement-plan.md`

Already planned and consistent with this research: Step A (ruler), B1–B5, I0–I6, MR1–MR6, P1/P4, SEC1–SEC3, FB1–FB3.
New relative to that plan: the **adapter seam and profile** (Q2, S1), **engine tier tags** (S2), **per-check packets
and context hygiene A/B** (Q4, S3), **filter-only verifier test and evidence-tier confidence** (Q6, S6), **router
by features** (S7), and the **clean-PR and seeded sets in the suite** (Q1). Nothing here argues for dropping an item
already in the plan.

---

## 9. What I could not verify, and what to check before relying on it

- "F1 0.066 real vs 0.847 synthetic" (arXiv 2606.15689): not found. Open the paper or drop the number.
- OpenCodeReview figures beyond the abstract page and first ~40K characters come from a model-extracted summary; the
  GitHub repo `alibaba/open-code-review` was not opened.
- Atlassian's actionability/factual filter effects are from a summarized section; comment counts with/without filters
  were not available. The blog and paper define "resolution" differently.
- AACR-Bench and CR-Bench figures are from search-result and overview-site summaries, not the papers' tables.
- Chroma "context rot" numbers were not opened; I used only the qualitative claim.
- The multi-agent debate, calibration and judge-bias items are abstract-level and mostly non-code or general-task
  studies. Their direction is consistent, their magnitudes are not transferable to ARW.
- The Anthropic "<1% incorrect" and Cursor "78% resolution" claims are vendor-internal, with no published method.
- All tool names marked [K] (SCIP indexers, oasdiff, buf, japicmp, Swift API digester, web-tree-sitter, etc.) are from
  background knowledge; confirm current features, licenses and host-only operation.
- I did not run ARW, read `impact.js`/`java-ast.js` bodies, or check what has landed since 2026-11-24.

## Sources (opened or surfaced this session)

- SWE-PRBench: https://arxiv.org/html/2603.26130v1 [R]
- OpenCodeReview: https://arxiv.org/abs/2608.09290 , https://arxiv.org/html/2608.09290 [R partial]
- AACR-Bench: https://arxiv.org/abs/2601.19494 [A]; CR-Bench: https://arxiv.org/abs/2603.11078 [A]; CR-Bench-v2: https://arxiv.org/pdf/2611.02566 [A]; SWR-Bench: https://arxiv.org/abs/2509.01494 [A]; c-CRAB: https://arxiv.org/pdf/2603.23448 [A]
- Adversarial Review (structured disagreement): https://arxiv.org/pdf/2608.18167 [A]
- Talk Isn't Always Cheap (debate failure modes): https://arxiv.org/abs/2509.05396 [A]; Peacemaker or Troublemaker: https://arxiv.org/abs/2509.23055 [A]
- RovoDev at Atlassian: https://arxiv.org/html/2601.01129v2 [R partial]; https://www.atlassian.com/blog/development/improving-code-reviewer-with-pr-context [R]
- BitsAI-CR: https://arxiv.org/abs/2501.15134 [A]
- Cursor Bugbot: https://cursor.com/blog/building-bugbot , https://cursor.com/blog/bugbot-learning [R,V]
- Anthropic Code Review: https://claude.com/blog/code-review [R,V]
- CodeRabbit: https://www.coderabbit.ai/blog/context-engineering-ai-code-reviews , https://docs.coderabbit.ai/integrations/code-graph-analysis [A,V]
- Greptile benchmarks: https://www.greptile.com/benchmarks [V]
- Go review with co-change context: https://arxiv.org/pdf/2606.01859 [A]
- Chroma Context Rot: https://research.trychroma.com/context-rot [A]
- Aider repo map (secondary): https://deepwiki.com/Aider-AI/aider/4.1-repository-mapping [A]
- GitHub stack-graphs (archived): https://github.com/github/stack-graphs [A]
- IRIS: https://arxiv.org/abs/2405.17238 ; SAST-Genius: https://arxiv.org/abs/2509.15433 ; Sifting the Noise: https://arxiv.org/abs/2601.22952 ; QASecClaw: https://arxiv.org/pdf/2605.01885 [A]
- OpenGrep vs Semgrep: https://semgrep.dev/docs/faq/comparisons/opengrep , https://github.com/opengrep/opengrep [A]
- Calibration: https://arxiv.org/pdf/2606.31159 , https://arxiv.org/pdf/2402.02047 [A]
- Judge bias: https://arxiv.org/abs/2505.16222 , https://arxiv.org/abs/2604.16790 , https://arxiv.org/abs/2603.08091 [A]
- Routing: https://arxiv.org/abs/2305.05176 (FrugalGPT), https://lmsys.org/blog/2024-07-01-routellm/ [A]
- Event-schema compatibility pattern (practitioner posts): https://theburningmonk.com/2025/04/how-to-detect-and-prevent-breaking-changes-in-event-schemas/ [A]

[Documentation index](README.md)
