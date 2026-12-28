'use strict';
// Settings behind the dashboard's Settings page: .env (typed, validated,
// comments and order preserved), config/repos.json and config/mcp.json.
// Secrets are write-only: reads report whether they are set, never values.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ROOT, writeFileAtomic, writeJsonAtomic, readJsonIfExists } = require('./util');
const git = require('./git');

const ENV_FILE = () => process.env.ARW_ENV_FILE || path.join(ROOT, '.env');
const REPOS_FILE = () => (process.env.ARW_REPOS_FILE ? path.resolve(process.env.ARW_REPOS_FILE) : path.join(ROOT, 'config', 'repos.json'));
const MCP_FILE = () => (process.env.ARW_MCP_CONFIG ? path.resolve(process.env.ARW_MCP_CONFIG) : path.join(ROOT, 'config', 'mcp.json'));

// key, group, type, default, help. type: string | number | bool | enum | secret | url
const ENV_SETTINGS = [
  ['ARW_JAVA_ANALYSIS_LEVEL', 'static', 'enum', 'diff', 'Java semantic analysis. Non-legacy levels require Java capabilities.', ['legacy','symbols','aliases','effects','flow','control','diff']],
  ['ARW_JAVA_SEMANTIC_CONTEXT', 'review', 'enum', 'on', 'Include scoped Java semantic evidence. Requires business checks and non-legacy analysis.', ['on','off']],
  ['ARW_JAVA_CAPABILITIES', 'static', 'enum', 'on', 'Index Java Core, Java EE, Jakarta EE and Spring evidence.', ['on', 'off']],
  ['ARW_JAVA_SEMANTIC_GRAPH', 'static', 'enum', 'on', 'Trace implicit Java execution. Requires ARW_JAVA_CAPABILITIES.', ['on', 'off']],
  ['ARW_JAVA_ASYNC_ORDERING', 'review', 'enum', 'off', 'Trace Java asynchronous ordering hints. Requires business checks.', ['on', 'off']],
  ['ARW_JAVA_CAUSAL_TRACE', 'review', 'enum', 'off', 'Link Java callback writes to local declarations and consumers. Requires business checks.', ['on', 'off']],
  ['ARW_ASSURANCE_ESCALATE','review','enum','off','One additional independent vote on an unresolved critical check. Requires review mode and both review budget limits.',['off','on']],
  ['ARW_ASSURANCE','review','enum','shadow','Traceability: shadow stores diagnostics, review also guides reviewers and reports coverage.',['off','shadow','review']],
  ['ARW_BEHAVIORAL_IMPACT','review','enum','shadow','Java behavior analysis. Shadow is visible only after planning.',['off','shadow','review']],
  ['ARW_BEHAVIOR_READERS','static','enum','inherit','Rank Java readers of changed fields. Inherits ARW_BEHAVIORAL_IMPACT.',['inherit','off','shadow','review']],
  ['ARW_BEHAVIOR_COMPARE','static','enum','inherit','Compare bounded inputs. Inherits ARW_BEHAVIORAL_IMPACT and requires readers.',['inherit','off','shadow','review']],
  ['ARW_BEHAVIOR_NEGATIVE_PATHS','static','enum','inherit','Check negative paths. Inherits ARW_BEHAVIORAL_IMPACT and requires compare.',['inherit','off','shadow','review']],
  ['ARW_BEHAVIOR_OBSERVABLES','static','enum','on','Trace Java state to observable boundaries.',['on','off']],
  ['ARW_BEHAVIOR_EFFECTIVE_STATE','static','enum','on','Evaluate paired Java states in the supported subset.',['on','off']],
  ['ARW_BEHAVIOR_EXPAND','static','enum','off','Select pinned supporting readers when coverage is incomplete.',['on','off']],
  ['ARW_BEHAVIOR_PATH_PAIRS','static','number','64','Paired inputs per entry point.',null,[1,1024]],
  ['ARW_BEHAVIOR_PREDICATE_ATOMS','static','number','32','Predicate evaluations per path.',null,[1,256]],
  ['ARW_BEHAVIOR_MAX_DEFINITIONS','static','number','32','Reaching definitions per storage location.',null,[1,256]],
  ['ARW_BEHAVIOR_CONTEXT_CHARS','review','number','6000','Observable evidence reference characters in review mode.',null,[1,100000]],
  ['ARW_BEHAVIOR_TRUST_STORE','review','string','','Absolute host path to the public key trust store.'],
  ['ARW_BEHAVIOR_TRANSACTION','static','enum','on','Inspect transaction metadata.',['on','off']],
  ['ARW_BEHAVIOR_ASYNC','static','enum','on','Inspect async boundaries.',['on','off']],
  ['ARW_BEHAVIOR_CROSS_SERVICE','static','enum','on','Match pinned HTTP and messaging candidates.',['on','off']],
  ['ARW_BEHAVIOR_MAX_SERVICE_HOPS','static','number','2','Repository transitions in service analysis.',null,[1,5]],
  ['ARW_EVIDENCE_LINKS','review','enum','required','Source links in new review packets.',['off','optional','required']],
  ['ARW_EVIDENCE_CONTEXT_CHARS','review','number','6000','Static evidence references per unit.',null,[0,100000]],
  ['ARW_HYPOTHESIS_REVIEW', 'review', 'enum', 'off', 'Require site-specific hypothesis verdicts (experimental).', ['on','off']],
  ['ARW_HYPOTHESIS_RULES', 'review', 'string', 'H01', 'Comma-separated Java rules H01,H02,H03.'],
  ['ARW_FEEDBACK_HINTS', 'review', 'enum', 'off', 'Include approved feedback reminders.', ['on','off']],
  ['ARW_FEEDBACK_HINTS_FILE', 'review', 'string', '', 'Local approved hint snapshot path.'],
  ['ARW_JAVA_WRITE_FAILURE', 'review', 'enum', 'off', 'Check failure and propagation at a callback write. Requires causal trace.', ['on', 'off']],
  ['ARW_JAVA_REBUTTAL_FOLLOWUP', 'review', 'enum', 'off', 'One targeted follow-up on unresolved Java rebuttals. Requires business checks.', ['on', 'off']],
  ['ARW_JAVA_BUSINESS_CHECKS', 'review', 'enum', 'on', 'Ask scoped Java business questions. Requires ARW_JAVA_SEMANTIC_GRAPH.', ['on', 'off']],
  ['CODEX_MODEL', 'executor', 'string', 'gpt-6-luna', 'Model for planning and review jobs (codex exec -m).'],
  ['CODEX_JUDGE_MODEL', 'executor', 'string', '', 'Model for red-team rebuttals and synthesis. Empty = same as CODEX_MODEL.'],
  ['CODEX_EFFORT', 'executor', 'enum', '', 'Reasoning effort. Empty = codex default; managed = never sent (the provider or company fixes it).', ['', 'managed', 'low', 'medium', 'high', 'xhigh', 'max']],
  ['CODEX_REVIEW_MODEL', 'executor', 'string', '', 'Model for the unit reviewers. Empty = CODEX_MODEL.'],
  ['CODEX_HUNT_MODEL', 'executor', 'string', '', 'Model for the free review of the whole PR. Empty = the review model.'],
  ['ARW_PLAIN_REVIEW', 'review', 'enum', 'off', 'Plain review P0: one free prompt over the whole PR answered in prose, then turned into quoted findings that are checked and red-teamed like the rest. off = pipeline units only.', ['off', 'on']],
  ['ARW_PLAIN_CONVERT_EFFORT', 'review', 'enum', 'medium', 'Reasoning effort for P0 prose-to-JSON conversion (prose review still uses hunt effort).', ['inherit', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']],
  ['ARW_HUNT_SCOPE', 'review', 'enum', 'top-risk', 'Scope of V0 free review on large PRs (>ARW_VIEWPOINT_FILES) when P0 plain review is on: top-risk = 1 risk-focused V0 over the top-N riskiest files; all = split V0_1..V0_k over every file.', ['top-risk', 'all']],
  ['ARW_STREAM_W3', 'review', 'enum', 'on', 'Stream eligible W3 blind red-team rebuttals inside the shared workers-bounded pool as soon as W1 packets pass, eliminating idle worker waits during slow W1 tails.', ['on', 'off']],
  ['ARW_UNIT_DOSSIER_CHARS', 'review', 'number', '24000', 'Character cap for the pre-fetched head-numbered scoped unit dossier (diff hunks + caller + lead snippets) appended to substantive unit prompts (never P0/V0). 0 = off.', null, [0, 100000]],
  ['ARW_QUALITY_STAGE', 'review', 'enum', 'full', 'Experimental quality stages for the offline comparison and approved pilots.', ['flow','verify','full']],
  ['ARW_QUALITY_MODE', 'review', 'enum', 'standard', 'Multi-agent quality pass. Shadow records proposed checks only. Deep adds independent reviews and bounded follow-ups.', ['standard','shadow','deep']],
  ['ARW_HOTSPOT_REHUNT', 'review', 'enum', 'off', 'After W1 finishes on the #1 highest-risk boosted substantive unit (when it found >= 1 defect), run one high-effort 2nd-pass rehunt over its files with prior findings masked out.', ['off', 'on']],
  ['ARW_HOTSPOT_VOTE', 'review', 'enum', 'on', 'Run a parallel reversed-order 2nd-pass technical vote on the #1 boosted multi-file hotspot unit inside W1 for consensus corroboration.', ['on', 'off']],
  ['ARW_PROMPT_DIET', 'review', 'enum', 'on', 'Compact large evidence-pack overview in shared prompt prefix and append scoped per-unit evidence slices; omit inline JSON Schema when native structured output is active; keep blind rebuttal prompts minimal.', ['on', 'off']],
  ['ARW_UNIT_EVIDENCE_CHARS', 'review', 'number', '8000', 'Character cap for scoped per-unit evidence slice appended under ARW_PROMPT_DIET. 0 = off.', null, [0, 50000]],
  ['ARW_FULL_FLOW', 'review', 'enum', 'auto', 'Bounded full-flow review (entry -> changed -> sink spines + up to 2 Flow Units): auto = spawn flow units when a flow spans >=2 units or crosses outside the diff; on = always; off = disabled.', ['auto', 'on', 'off']],
  ['ARW_PARALLEL_FLOW', 'review', 'enum', 'on', 'Run full-flow units (F1/F2) in parallel inside W1 (with independent dependency_refs: [] and streaming W3) instead of waiting sequentially for W2. off = sequential W2 after dependency packets.', ['on', 'off']],
  ['ARW_FLOW_DOSSIER_CHARS', 'review', 'number', '32000', 'Character cap for the pre-fetched scoped unit dossier on full-flow units (entrypoint, sinks, entity/controller siblings, async consumers, global guards). 0 = off.', null, [0, 100000]],
  ['ARW_FLOW_MAX_ENTRYPOINTS', 'static', 'number', '5', 'Maximum unique entrypoints expanded by full-flow spine builder before applying the fan-out guard.', null, [1, 20]],
  ['ARW_FLOW_MAX_SEEDS', 'static', 'number', '25', 'Changed declarations explored for entrypoints.', null, [1, 100000]],
  ['ARW_FLOW_MAX_VISITS', 'static', 'number', '300', 'Reverse traversal visit budget.', null, [20, 1000000]],
  ['ARW_FLOW_MAX_HOPS', 'static', 'number', '5', 'Maximum reverse call hops (including bounded DI interface resolution) traced by full-flow spine builder.', null, [1, 8]],
  ['ARW_FLOW_FORWARD_HOPS', 'static', 'number', '3', 'Maximum forward call hops traced from changed code down to downstream sinks (0 = local only).', null, [0, 5]],
  ['ARW_FLOW_INVARIANTS', 'static', 'enum', 'on', 'Zero-token Wave 4 flow-invariant leads (missing sibling auth/tx, HTTP/un-outboxed event inside transaction) routed into lead triage.', ['on', 'off']],
  ['ARW_IMPLICIT_SPEC', 'static', 'enum', 'on', 'Zero-token Wave 5A implicit codebase spec miner (negative guardrails, sibling parity, entity nullability, recent fix commits) fed into prompts and W3.', ['on', 'off']],
  ['ARW_EVAL_TIMEOUT_MS', 'executor', 'number', '3600000', 'Timeout per eval case subprocess in arw eval run / resume (ms).', null, [60000, 14400000]],
  ['ARW_EVAL_REPO_MAP', 'review', 'string', '', 'Optional local repo path remapping for portable arw eval cases/run (e.g. keycloak-greptile=D:\\path\\keycloak;mt5-trade=D:\\path\\mt5-trade or JSON object).'],
  ['ARW_CACHE_WARM', 'review', 'enum', 'off', 'Opt-in: run one lightweight non-hunt W1 job alone before fanning out parallel workers to prime the provider prefix cache.', ['off', 'on']],
  ['ARW_REBUTTAL_SEVERITY', 'review', 'enum', 'P3', 'Lowest severity challenged by blind red-team in W3 (excluding suggestions and pre-existing findings).', ['P2', 'P3']],
  ['ARW_MAX_INLINE_COMMENTS', 'review', 'number', '7', 'Maximum defect comments posted inline on GitHub (ranked by corroboration, severity and votes; overflow goes to a collapsible summary). 0 = unlimited.', null, [0, 100]],
  ['ARW_PREEXISTING_MIN_SEVERITY', 'review', 'enum', 'P2', 'Minimum severity rendered in the collapsed Pre-existing section of published GitHub PR reviews (P1 or P2; P3/P4 counted in omitted note).', ['P1', 'P2', 'P3', 'P4']],
  ['ARW_PREEXISTING_MAX', 'review', 'number', '3', 'Maximum pre-existing P1/P2 advisory items included in the published GitHub review body (0 = omit all pre-existing from review body; full list remains in report.md).', null, [0, 20]],
  ['ARW_HUNT_LENSES', 'review', 'string', '1', 'Free reviews of the whole PR: 0/off (no V0 lenses), a number (1-4), or lenses by name (general, business, adversarial, maintainer). More lenses stand in for effort a provider will not raise.'],
  ['ARW_HUNT_MODELS', 'review', 'string', '', 'Comma-separated models given to the free reviews in turn (for example two self-hosted models). Empty = CODEX_HUNT_MODEL.'],
  ['ARW_REFACTOR', 'review', 'enum', 'off', 'Refactor suggestions: after the review, a simplifier proposes simpler code for the lines the PR added. The runtime keeps a proposal only when its replacement measures simpler; none of it reaches the verdict. One more model job per review.', ['off', 'on']],
  ['ARW_REFACTOR_LINT_GATE', 'review', 'enum', 'on', 'Re-run static linters and built-in secret scanner after applying refactor suggestions; any new hit marks the suggestion BROKEN.', ['on', 'off']],
  ['ARW_SOLUTION_ADVISOR', 'review', 'enum', 'off', 'Opt-in post-review solution advisor: proposes structured remediation options (minimal_patch, refactor, contract_change, design_change), plan steps and follow-up PR notes per standing defect cluster. Non-blocking; never changes the verdict.', ['off', 'on']],
  ['ARW_RUNTIME_GROUNDER', 'review', 'enum', 'on', '0-token runtime quote grounder and diff-anchor coverage canonicalizer (recovers UTF-8 mojibake/truncated quotes while keeping strict verbatim verification).', ['on', 'off']],
  ['ARW_GRAPH_PLANNER', 'review', 'enum', 'auto', '0-token size-bounded graph community planner: auto = use when no confirmed formal ticket spec exists; on = always; off = legacy LLM planner.', ['auto', 'on', 'off']],
  ['ARW_MAX_COMMUNITIES', 'review', 'number', '6', 'Maximum causal community units produced by the 0-token graph planner.', null, [1, 20]],
  ['ARW_MAX_COMMUNITY_FILES', 'review', 'number', '14', 'Maximum reviewable files per graph community before recursive size-bounded splitting.', null, [3, 100]],
  ['ARW_SKIP_SYNTHESIS', 'review', 'enum', 'on', 'Skip the W4 LLM synthesis call and rely on deterministic runtime outcome/report generation (off = run legacy W4 coordinator synthesis).', ['on', 'off']],
  ['ARW_GRAPH_MCP', 'executor', 'enum', 'on', 'Attach the local read-only arw-graph-mcp server to codex workers for sub-millisecond UTF-8 reads, caller lookups, and flow traces.', ['on', 'off']],
  ['ARW_BRAIN_BACKEND', 'static', 'enum', 'auto', 'Persistent incremental Repo Brain backend: auto (node:sqlite on Node 22+, compact pack fallback on Node 20), sqlite, or pack.', ['auto', 'sqlite', 'pack']],
  ['ARW_JAVA_AST_SCOPE', 'static', 'enum', 'auto', 'javac AST scope mode: auto (advanced uses the smaller of the scope and file limits), scoped, or all. Failed full analysis may retry scoped.', ['auto', 'scoped', 'all']],
  ['ARW_JAVA_AST_SCOPE_MAX', 'static', 'number', '1500', 'Maximum Java files included in PR-scoped javac AST closure.', null, [100, 8000]],
  ['ARW_SCHEMA_READER', 'static', 'enum', 'on', 'Zero-token DB migration & schema constraint reader (Liquibase XML, SQL DDL, Prisma) fed into implicit spec and W3 oracle cards.', ['on', 'off']],
  ['ARW_ORACLE_CARDS', 'review', 'enum', 'on', 'Attach positive-evidence oracle cards (DB constraints, @Version/lock, @ExceptionHandler, global guards) to W3 red-team prompts without auto-dismissing missing graph edges.', ['on', 'off']],
  ['ARW_MAX_LEADS_PER_UNIT', 'review', 'number', '15', 'Maximum added-line static/secret/CI leads assigned per unit for explicit LLM reachability triage. 0 = off.', null, [0, 100]],
  ['ARW_STRUCTURAL_LEADS', 'static', 'enum', 'on', 'Zero-token built-in structural/contract lead detectors (nullable callee dereference, falsy-zero .get(), zip(dict.values()), undeclared serializer keys, ReDoS, loop rescan, unused private methods) routed to LLM triage.', ['on', 'off']],
  ['ARW_REDTEAM_EXCLUDED_RANGES', 'review', 'enum', 'off', 'Show reviewed-code exclusion ranges in blind W3 prompts without sharing additional quotes or reviewer metadata.', ['off', 'on']],
  ['ARW_REDTEAM_STRICT', 'review', 'enum', 'on', 'Require FINDING_STANDS red-team rebuttals to quote code outside the finding\'s own lines (caller, callee, guard, or enclosing context) rather than merely re-quoting the claim.', ['on', 'off']],
  ['ARW_SMART_W3', 'review', 'enum', 'on', 'Prioritize SINGLE_PASS findings first in W3 red-team rebuttal and skip redundant W3 on clusters already corroborated by both >=2 voters and a static tool lead.', ['on', 'off']],
  ['ARW_TRUST_TIER_INLINE', 'review', 'enum', 'on', 'Gate inline PR review comments by trust tier: CORROBORATED and W3-verified SINGLE_PASS go inline; unverified SINGLE_PASS goes into the Needs verification body section.', ['on', 'off']],
  ['ARW_REDTEAM_ACTION', 'review', 'enum', 'withdraw', 'How a red-team FINDING_WITHDRAWN verdict affects a finding: withdraw = move to Withdrawn section; flag = keep visible and open as disputed until human review.', ['withdraw', 'flag']],
  ['ARW_REBUTTAL_CALIBRATION','review','enum','off','Surface contract uncertainty and independent rebuttal disagreements. Shadow records diagnostics only.',['off','shadow','on']],
  ['ARW_UNRESOLVED_BLOCKS', 'review', 'enum', 'off', 'Whether UNRESOLVED red-team verdicts still block merge (off = demote to non-blocking question bucket; on = keep blocking).', ['off', 'on']],
  ['ARW_TEST_PATH_NONBLOCKING', 'review', 'enum', 'on', 'Demote findings whose reviewed code evidence lies 100% in test/test-framework/spec paths (excluding secret leaks) from blocking defect to non-blocking question bucket.', ['on', 'off']],
  ['ARW_SINGLE_PASS_BLOCKS', 'review', 'enum', 'off', 'Whether speculative SINGLE_PASS findings (1 vote across >=2 file voters, no tool hit, not Class I deterministic or F* flow) block merge (off = route to non-blocking needs_verification bucket; on = keep blocking).', ['off', 'on']],
  ['ARW_SPEC_MODE', 'review', 'enum', 'lightweight', 'Ticket/PR requirement mode: lightweight = atomic AC checklist + zero-token missing-dimension check (no decision table LLM call); formal = full decision table + SPEC gate; auto = formal only for high-risk multi-rule money/security specs.', ['lightweight', 'formal', 'auto']],
  ['ARW_STRICT_SPEC_DIMENSIONS', 'review', 'enum', 'on', 'Block ARW_AUTO_APPROVE_SPEC=1 when deterministic missing-dimension checks flag money or security gaps.', ['on', 'off']],
  ['CODEX_OUTPUT_SCHEMA_OFF_FOR', 'executor', 'string', '', 'Disable native schema for these exact model names (comma-separated, case-insensitive).'],
  ['ARW_PACKET_COMPLETION', 'review', 'enum', 'targeted', 'Request missing fields and coverage rows for Codex without native schema. Legacy requests the whole packet.', ['legacy', 'targeted']],
  ['ARW_EVIDENCE_REPAIR', 'review', 'enum', 'off', 'Repair only invalid graph links in targeted Codex packets using frozen quote locations.', ['off', 'targeted']],
  ['ARW_EVIDENCE_REFS','review','enum','id','Use unit-local @ indices for inline targeted graph links.',['id','index']],
  ["ARW_COVERAGE_EVIDENCE","review","enum","off","Experimental coverage evidence.",["off","shadow","enforce"]],
  ["ARW_CONTEXT_TELEMETRY","review","enum","off","Experimental context telemetry.",["off","observe"]],
  ["ARW_SPLIT_PLANNER","review","enum","legacy","Experimental split planner.",["legacy","delivery"]],
  ["ARW_SEMANTIC_INDEX","review","enum","off","Experimental semantic index.",["off","lazy"]],
  ["ARW_TOKEN_ESTIMATOR","review","enum","legacy","Experimental token estimator.",["legacy","calibrated"]],
  ["ARW_BUDGET_FORECAST","review","enum","off","Experimental budget forecast.",["off","observe"]],
  ["ARW_SEAM_BATCHING","review","enum","off","Experimental seam batching.",["off","experimental"]],
  ["ARW_SEMANTIC_SELECTION","review","enum","legacy","Experimental semantic selection.",["legacy","shadow"]],
  ["ARW_PROMPT_PREFIX","review","enum","legacy","Experimental prompt prefix.",["legacy","stable"]],
  ["ARW_SPLIT_REUSE","review","enum","off","Experimental split reuse.",["off","shadow"]],
  ["ARW_CONTEXT_GUARD","review","enum","observe","Per-request admission",["observe","enforce"]],
  ["ARW_CONTEXT_WINDOW_TOKENS","review","number","0","Verified model context window, 0 unknown",null,[0,100000000]],
  ["ARW_CONTEXT_MAX_INPUT_TOKENS","review","number","0","Maximum estimated input per request, 0 unset",null,[0,100000000]],
  ["ARW_CONTEXT_OUTPUT_RESERVE","review","number","0","Output reserve in tokens",null,[0,100000000]],
  ["ARW_CONTEXT_OVERHEAD_TOKENS","review","number","0","Executor and attachment overhead in tokens",null,[0,100000000]],
  ["ARW_CONTEXT_SAFETY_PERCENT","review","number","20","Context safety margin",null,[0,99]],
  ["ARW_CONTEXT_MAX_RECOVERY","review","number","1","Smaller fresh retries per job",null,[0,2]],
  ["ARW_SEMANTIC_DELIVERY","review","enum","inline","Semantic evidence delivery",["inline","compact","hybrid"]],
  ["ARW_SEMANTIC_PRESENTATION","review","enum","legacy","Experimental lossless Java semantic presentation.",["legacy","compact_alias"]],
  ["ARW_CONTEXT_SPLIT","review","enum","off","Split oversized review units",["off","auto"]],
  ["ARW_CONTEXT_SPLIT_MAX_DEPTH","review","number","3","Maximum split depth",null,[1,8]],
  ["ARW_CONTEXT_SPLIT_MAX_CHILDREN","review","number","8","Maximum split leaves per root",null,[2,64]],
  ['ARW_PAYMENT_DATA','review','enum','auto','Mask recognized payment data in text. Use restricted for all jobs on repositories that may contain card data. Requires text-only Codex sessions without tools.',['auto','restricted']],
  ['ARW_CONTEXT_COMPACTION','review','enum','off','Factor shared graph fields and isolate targeted evidence repairs.',['off','compact']],
  ['ARW_NUMBERED_PATCH','review','enum','off','Show assigned hunks for technical drafts. Context also includes unchanged lines of assigned files within the same size limit.',['off','on','context']],
  ['ARW_MCP_COMPACTION','review','enum','off','Group repeated grep paths or compact numbered read prefixes after existing limits.',['off','grep','read','both']],
  ['ARW_EVIDENCE_CONTRACT_CLARITY', 'review', 'enum', 'off', 'Clarify the three orthogonal evidence channels (code sources with counter role, graph node IDs only in supports/counter_evidence, prose in verification.detail) without changing the schema or validator.', ['off', '2a0']],
  ['ARW_JSON_RECOVERY','review','enum','off','Recover up to eight trailing closers, a redundant final Reviewer citation brace, or matching extra braces in a citation and its verification copy. Shadow only measures.',['off','shadow','on']],
  ['CODEX_OUTPUT_SCHEMA', 'executor', 'bool', '0', 'Opt in to native --output-schema. With it off, ARW requests JSON in the prompt and validates the result locally.'],
  ['CODEX_USE_USER_CONFIG', 'executor', 'bool', '0', 'Load ~/.codex/*.toml (plugins, MCP servers, profiles) into the workers\' private CODEX_HOME. Off = lean workers. Never the global AGENTS.md or skills.'],
  ['ARW_PAYMENT_PROVIDER','executor','enum','default','Payment sessions only. byok uses the HTTPS Responses provider in the user Codex home arw-payment.json without loading profiles.',['default','byok']],
  ['CODEX_PROFILE', 'executor', 'string', '', 'codex profile (-p); only with user config.'],
  ['CODEX_WINDOWS_SANDBOX', 'executor', 'enum', 'unelevated', 'Windows sandbox for workers (codex >= 0.162).', ['unelevated', 'elevated']],
  ['ARW_EXECUTOR', 'executor', 'enum', 'codex', 'CLI that runs the model jobs. copilot = GitHub Copilot CLI: no structured output (the repair loop keeps JSON valid), repo instructions and hooks never loaded; the CODEX_* model and effort settings still apply.', ['codex', 'copilot']],
  ['COPILOT_SANDBOX', 'executor', 'bool', '0', 'Copilot only. 1 = the experimental OS sandbox makes the checkout read-only (proven by a write canary at preflight). 0 = read tools and an allowlist of read commands; a job that changes the checkout fails.'],
  ['ARW_WORKER_ENV', 'executor', 'string', '', 'Comma-separated environment variables model workers also receive. Workers read untrusted PR code: they get system, locale, proxy, toolchain and provider-key variables only (plus env_key names from the copied codex config and COPILOT_GITHUB_TOKEN for copilot), never Jira, GitHub or Confluence credentials. Name a credential here only if you accept that.'],
  ['COPILOT_BIN', 'executor', 'string', '', 'Copilot only. The copilot JS entry or binary. Empty = the npm install.'],
  ['CODEX_TIMEOUT_MS', 'executor', 'number', '1800000', 'Timeout per model call (ms).', null, [60000, 7200000]],
  ['ARW_SESSION_RESUME', 'executor', 'enum', 'on', 'Resume the same Codex session (codex exec resume <thread_id>) after timeout, stall, network drop or silent turn instead of restarting cold.', ['on', 'off']],
  ['ARW_MAX_RESUME_ATTEMPTS', 'executor', 'number', '2', 'Maximum same-thread session resumes per attempt before falling back to a fresh retry.', null, [0, 5]],
  ['ARW_NETWORK_STALL_MS', 'executor', 'number', '180000', 'Kill a codex subprocess that emits zero bytes for this duration (ms) during initial connection / pre-command phase. 0 = off.', null, [0, 3600000]],
  ['ARW_REASONING_STALL_MS', 'executor', 'number', '600000', 'Kill a codex subprocess that emits zero bytes for this duration (ms) once active in reasoning/post-command phase (high/xhigh/max effort or after >=1 shell command). 0 = off.', null, [0, 3600000]],
  ['ARW_MAX_NETWORK_RETRIES', 'executor', 'number', '3', 'Retries with jittered exponential backoff for transient network/5xx transport errors before failing an attempt.', null, [0, 10]],
  ['ARW_NETWORK_BACKOFF_MS', 'executor', 'number', '5000', 'Base delay (ms) for jittered exponential backoff on network/stall retries.', null, [100, 120000]],
  ['ARW_PROVIDER_BREAKER', 'executor', 'number', '5', 'Consecutive transport/stall/rate-limit failures before opening the in-process provider circuit breaker. 0 = off.', null, [0, 50]],
  ['ARW_PROVIDER_BREAKER_COOLDOWN_MS', 'executor', 'number', '60000', 'Cooldown duration (ms) while the provider circuit breaker is open before sending a half-open probe.', null, [1000, 600000]],
  ['ARW_LIVE_PROGRESS', 'executor', 'enum', 'on', 'Stream concise command and turn progress lines into driver.log while model workers run.', ['on', 'off']],
  ['ARW_PROXY_ROUTES', 'executor', 'string', '', 'Opt-in comma-separated failover CONNECT routes for LLM worker calls only (e.g. http://corp-proxy:8080,DIRECT). TLS stays end-to-end.'],
  ['ARW_PROXY_ALLOW_HOSTS', 'executor', 'string', '', 'Extra comma-separated provider hostnames (or *.domain patterns) allowed through the ARW_PROXY_ROUTES loopback CONNECT relay.'],
  ['ARW_WORKERS', 'review', 'number', '4', 'Parallel review workers.', null, [1, 8]],
  ['ARW_REVIEW_MODE', 'review', 'enum', 'multi-agent', 'How a review runs unless a flag says otherwise. multi-agent: planner, units, seams, red team, synthesis. single-agent: one reviewer over the whole diff (cheaper, less coverage). free-review: only the whole-PR free reviews (ARW_HUNT_LENSES) and the plain review, no planned units; review items are not graded (an eval baseline).', ['multi-agent', 'single-agent', 'free-review']],
  ['ARW_PRESET', 'review', 'enum', '', 'The preset last applied from Settings or arw setup (informational).', ['', 'fast', 'thorough']],
  ['ARW_REPAIR_ATTEMPTS', 'review', 'number', '2', 'Repairs of an invalid model answer before one fresh retry.', null, [0, 5]],
  ['ARW_OUTPUT_LANGUAGE', 'review', 'string', 'English', 'Language of titles, explanations and given/when/then. Quotes stay verbatim.'],
  ['ARW_PR_INTENT', 'review', 'enum', 'review', 'A PR review without a ticket run derives the intent (business or technical) from the PR description, linked issues, commit messages and the comments and test names its author added (never the code) and builds the usual spec tables. review: reviews right away against that spec, labelled unconfirmed until a person approves it. confirm: the review waits until a person approves it. off: no intent.', ['review', 'confirm', 'off']],
  ['ARW_AUTO_APPROVE_SPEC', 'review', 'bool', '0', 'Let a deterministic policy approve clean specs (no gaps, contradictions or inferred rules).'],
  ['ARW_TICKET_MAX_CALLS', 'review', 'number', '0', 'Ticket model calls across stages and retries. 0 = no limit.', null, [0, 1000]],
  ['ARW_TICKET_MAX_INPUT_TOKENS', 'review', 'number', '0', 'Ticket input-token admission estimate across stages. 0 = no limit.', null, [0, 100000000]],
  ['ARW_MAX_CALLS', 'review', 'number', '0', 'Budget: most model calls per review run (planning + review). 0 = no limit.', null, [0, 1000]],
  ['ARW_MAX_INPUT_TOKENS', 'review', 'number', '0', 'Budget: most input tokens per review run. 0 = no limit.', null, [0, 100000000]],
  ['ARW_LARGE_PR_FILES', 'review', 'number', '60', 'A PR with more reviewable files is flagged as large (split proposal).', null, [1, 10000]],
  ['ARW_LARGE_PR_LINES', 'review', 'number', '2000', 'A PR with more changed lines is flagged as large.', null, [1, 1000000]],
  ['ARW_VIEWPOINT_FILES', 'review', 'number', '25', 'Most files per whole-diff viewpoint part (V0_1, V0_2, ...).', null, [5, 500]],
  ['ARW_JAVA_AST', 'static', 'enum', 'on', 'Resolve Java calls with javac (needs a JDK 11+ on PATH; nothing from the repository is executed).', ['on', 'off']],
  ['ARW_AST_ENGINE', 'static', 'enum', 'auto', 'Non-Java symbol/call indexer tier: auto (Tier 0 built-in + optional Tier 1 ast-grep/ctags), structural (Tier 0 only), ast-grep, or ctags.', ['auto', 'structural', 'ast-grep', 'ctags']],
  ['ARW_AST_GREP_BIN', 'static', 'string', '', 'Path to ast-grep binary when not on PATH.'],
  ['ARW_CTAGS_BIN', 'static', 'string', '', 'Path to Universal Ctags binary when not on PATH.'],
  ['ARW_INDEX_CACHE', 'static', 'enum', 'on', 'Persistent (tool_digest, blob_sha) symbol index cache under runs/cache/index/.', ['on', 'off']],
  ['ARW_COCHANGE_COMMITS', 'static', 'number', '300', 'Git log commit window for evolutionary coupling partners and fix-churn hotspot scoring. 0 = off.', null, [0, 5000]],
  ['ARW_MAX_CALLEE_CARDS', 'static', 'number', '12', 'Maximum compact zero-build Callee Contract Cards included in the evidence pack. 0 = off.', null, [0, 50]],
  ['ARW_MAX_TESTS_PER_SOURCE', 'static', 'number', '4', 'Maximum loose name/reference test matches rendered per source file in evidence-pack.txt (changed-in-PR and call-graph tests are always shown; static.json keeps all). 0 = unlimited.', null, [0, 50]],
  ['ARW_COALESCE_UNITS', 'review', 'enum', 'on', 'Deterministically coalesce tiny low-risk micro-units on large PRs (>12 substantive units) while preserving high-risk, lead-bearing, and item-bearing units.', ['on', 'off']],
  ['ARW_JAVA_HOME', 'static', 'string', '', 'JDK for the Java indexer (its bin/java is used). Empty = java on PATH. Use a JDK at least as new as the Java your projects build with.'],
  ['ARW_JAVA_CLASSPATH', 'static', 'string', '', 'Extra classpath for javac (library jars), so more calls resolve.'],
  ['ARW_STATIC', 'static', 'enum', 'on', 'Run linters on the changed files before planning.', ['on', 'off']],
  ['ARW_IMPACT_MAX_FILES', 'static', 'number', '0', 'Most Java/Python files impact analysis indexes. 0 = all; files left out are named in the report as not searched.', null, [0, 1000000]],
  ['ARW_IMPACT_MAX_EDGES', 'static', 'number', '40', 'Graph traversal sites per level. Large Reviewer jobs also retain direct caller checks beyond the limit. 0 removes the edge cap and includes all indexed changed declarations in the direct search. Other analysis limits still apply.', null, [0, 100000]],
  ['ARW_PYTHON', 'static', 'string', '', 'Python interpreter used to inspect installed package sources for third-party dependency checks. Empty = first of python, python3, py.'],
  ['ARW_RUFF_BIN', 'static', 'string', '', 'Path to ruff when it is not on PATH (e.g. ...\\Python312\\Scripts\\ruff.exe).'],
  ['ARW_SEMGREP_BIN', 'static', 'string', '', 'Path to semgrep when it is not on PATH.'],
  ['ARW_SEMGREP_CONFIG', 'static', 'string', '', 'semgrep rules (file or directory). Empty = ARW pinned baseline rules in config/policies/semgrep/baseline.yml.'],
  ['ARW_SEMGREP_ALLOW_REPO_CONFIG', 'static', 'bool', '0', 'Opt-in: allow semgrep to read .semgrep.yml from the reviewed checkout instead of ARW pinned baseline rules.'],
  ['ARW_PMD_BIN', 'static', 'string', '', 'Path to the pmd executable when it is not on PATH (a .bat cannot be run without a shell).'],
  ['ARW_PMD_RULESETS', 'static', 'string', '', 'PMD rulesets. Empty = rulesets/java/quickstart.xml.'],
  ['ARW_WATCH', 'automation', 'enum', 'off', 'Dashboard polls repositories marked Watch and reviews new PRs and new pushes.', ['off', 'on']],
  ['ARW_WATCH_INTERVAL', 'automation', 'number', '300', 'Seconds between polls (at least 60).', null, [60, 86400]],
  ['ARW_SLACK_WEBHOOK', 'automation', 'secret', '', 'Slack incoming webhook: a summary when a review finishes (finding titles leave this machine).'],
  ['ARW_NOTIFY_WEBHOOK', 'automation', 'secret', '', 'Any URL that accepts a JSON POST when a review finishes.'],
  ['ARW_NOTIFY_ON', 'automation', 'enum', 'findings', 'Notify for every review, only with findings, or only with P1/P2 (or a failed review).', ['all', 'findings', 'blocking']],
  ['ARW_DASHBOARD_URL', 'automation', 'url', '', 'Base URL of this dashboard, for links in notifications.'],
  ['JIRA_URL', 'jira', 'url', '', 'Jira base URL (REST source).'],
  ['JIRA_PAT', 'jira', 'secret', '', 'Jira personal access token (Server/DC).'],
  ['JIRA_EMAIL', 'jira', 'string', '', 'Jira Cloud account email.'],
  ['JIRA_API_TOKEN', 'jira', 'secret', '', 'Jira Cloud API token.'],
  ['CONFLUENCE_URL', 'jira', 'url', '', 'Confluence base URL.'],
  ['CONFLUENCE_PAT', 'jira', 'secret', '', 'Confluence personal access token (Server/DC).'],
  ['CONFLUENCE_EMAIL', 'jira', 'string', '', 'Confluence Cloud email (defaults to JIRA_EMAIL).'],
  ['CONFLUENCE_API_TOKEN', 'jira', 'secret', '', 'Confluence Cloud API token (defaults to JIRA_API_TOKEN).'],
  ['ARW_CONFLUENCE_SEARCH', 'jira', 'bool', '1', 'Also search Confluence for pages mentioning the ticket key.'],
  ['ATLASSIAN_MCP_TOKEN', 'mcp', 'secret', '', 'Token an HTTP MCP server expects; reference it as ${ATLASSIAN_MCP_TOKEN} in headers.'],
  ['ARW_TICKET_RESEARCH', 'mcp', 'enum', 'auto', 'Prefix-routed MCP knowledge-base research stage after ticket intake (auto = runs when ticket prefix matches configured KB sources, on, off).', ['auto', 'on', 'off']],
  ['ARW_KB_PREFIX_SPACES', 'mcp', 'string', '', 'Map Jira ticket prefixes to Confluence spaces for ticket research, e.g. PAY:PAYMENTS|BILLING,AUTH:SEC,*:ENG.'],
  ['ARW_RESEARCH_MAX_PAGES', 'mcp', 'number', '6', 'Maximum KB articles fetched and saved under evidence/kb-*.md per ticket research run.', null, [1, 20]],
].map(([key, group, type, def, help, options, range]) => ({ key, group, type, default: def, help, options: options || null, range: range || null }));

const BY_KEY = new Map(ENV_SETTINGS.map((s) => [s.key, s]));

// What a new user needs to look at (with the repositories); the rest is
// Advanced and fine at its default.
const ESSENTIAL_KEYS = ['CODEX_MODEL', 'CODEX_EFFORT', 'ARW_OUTPUT_LANGUAGE', 'ARW_WORKERS', 'ARW_MAX_CALLS', 'ARW_PR_INTENT'];

// ---------- .env ----------
function parseEnvFile(text) {
  return String(text)
    .split(/\r?\n/)
    .map((line) => {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (!m || line.trim().startsWith('#')) return { line };
      let value = m[2];
      if (/^(['"]).*\1$/.test(value)) value = value.slice(1, -1);
      return { line, key: m[1], value };
    });
}

function readEnvFile() {
  const file = ENV_FILE();
  return fs.existsSync(file) ? parseEnvFile(fs.readFileSync(file, 'utf8')) : [];
}

function quote(value) {
  return /[\s#"'=]/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value;
}

// Effective values with their source; secrets only as set/unset.
function readEnvSettings() {
  const fileValues = new Map(readEnvFile().filter((e) => e.key).map((e) => [e.key, e.value]));
  return ENV_SETTINGS.map((s) => {
    const inFile = fileValues.has(s.key);
    const value = inFile ? fileValues.get(s.key) : process.env[s.key];
    // A variable set in the shell beats .env (loadEnv never overrides), so
    // say so instead of showing a file value that is not in effect.
    const shadowed = inFile && process.env[s.key] !== undefined && process.env[s.key] !== fileValues.get(s.key);
    const source = shadowed ? 'environment (overrides .env)' : inFile ? '.env' : process.env[s.key] !== undefined ? 'environment' : 'default';
    const base = { key: s.key, group: s.group, type: s.type, default: s.default, help: s.help, options: s.options, range: s.range, source, essential: ESSENTIAL_KEYS.includes(s.key) };
    if (s.type === 'secret') return { ...base, set: Boolean(value) };
    return { ...base, value: value === undefined ? '' : value };
  });
}

function redteamExcludedRangesMode(env = process.env) {
  const value = env.ARW_REDTEAM_EXCLUDED_RANGES;
  if (value === undefined) return 'off';
  if (value === 'off' || value === 'on') return value;
  throw new Error('ARW_REDTEAM_EXCLUDED_RANGES must be off or on');
}

function validateValue(s, value) {
  if (s.key === 'ARW_REDTEAM_EXCLUDED_RANGES' && value === '') return s.key + ': must be off or on';
  if (value === '' && s.type !== 'bool') return null;
  if (/[\r\n]/.test(value)) return `${s.key}: must be a single line`;
  if (s.type === 'bool' && !['0', '1'].includes(value)) return `${s.key}: must be 0 or 1`;
  if (s.type === 'enum' && !s.options.includes(value)) return `${s.key}: must be one of ${s.options.filter(Boolean).join(', ')}`;
  if (s.type === 'number') {
    const n = Number(value);
    if (!Number.isInteger(n)) return `${s.key}: must be a whole number`;
    if (s.range && (n < s.range[0] || n > s.range[1])) return `${s.key}: must be between ${s.range[0]} and ${s.range[1]}`;
  }
  if (s.type === 'url' && !/^https?:\/\/[^\s]+$/.test(value)) return `${s.key}: must be an http(s) URL`;
  if (s.key === 'ARW_WORKER_ENV' && !/^[A-Za-z_][A-Za-z0-9_]*(\s*,\s*[A-Za-z_][A-Za-z0-9_]*)*$/.test(value)) return `${s.key}: variable names separated by commas`;
  if (['CODEX_MODEL', 'CODEX_JUDGE_MODEL', 'CODEX_PROFILE'].includes(s.key) && !/^[A-Za-z0-9._:\-/]+$/.test(value)) return `${s.key}: letters, digits and . _ : - / only`;
  return null;
}

// changes: { KEY: "value" | null }. null removes the key (back to default).
// Secrets: "" keeps the current value; null clears it.
function writeEnvSettings(changes) {
  const errors = [];
  const apply = new Map();
  for (const [key, raw] of Object.entries(changes || {})) {
    const s = BY_KEY.get(key);
    if (!s) {
      errors.push(`${key}: not a known setting`);
      continue;
    }
    if (raw === null) {
      apply.set(key, null);
      continue;
    }
    const value = key === 'ARW_REDTEAM_EXCLUDED_RANGES' ? String(raw) : String(raw).trim();
    if (s.type === 'secret' && value === '') continue;
    const err = validateValue(s, value);
    if (err) errors.push(err);
    else apply.set(key, value);
  }
  if ([...apply.keys()].some(k => /^ARW_(HYPOTHESIS_|FEEDBACK_HINTS)/.test(k) || /^ARW_JAVA_(CAPABILITIES|SEMANTIC_GRAPH|BUSINESS_CHECKS|SEMANTIC_CONTEXT|ANALYSIS_LEVEL)$/.test(k))) {
    const next = Object.fromEntries(readEnvSettings().map(s => [s.key, s.value]));
    for (const [key, value] of apply) next[key] = value;
    try { require('./java-capabilities').settings(next); } catch (err) { errors.push(err.message); }
  }
  if (errors.length) {
    const e = new Error(errors.join('; '));
    e.status = 422;
    throw e;
  }
  const entries = readEnvFile();
  const seen = new Set();
  const out = [];
  for (const e of entries) {
    if (!e.key || !apply.has(e.key)) {
      out.push(e.line);
      continue;
    }
    seen.add(e.key);
    const v = apply.get(e.key);
    if (v !== null && v !== '') out.push(`${e.key}=${quote(v)}`);
  }
  const added = [...apply].filter(([k, v]) => !seen.has(k) && v !== null && v !== '');
  if (added.length) {
    if (out.length && out[out.length - 1] !== '') out.push('');
    out.push('# set from the dashboard');
    for (const [k, v] of added) out.push(`${k}=${quote(v)}`);
  }
  while (out.length && out[out.length - 1] === '') out.pop();
  writeFileAtomic(ENV_FILE(), `${out.join('\n')}\n`);
  // Jobs are spawned with this process's environment: apply immediately.
  for (const [k, v] of apply) {
    if (v === null || v === '') delete process.env[k];
    else process.env[k] = v;
  }
  return { updated: [...apply.keys()] };
}

// Model names codex knows about, for suggestions.
function modelSuggestions() {
  const cache = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'models_cache.json');
  try {
    const text = fs.readFileSync(cache, 'utf8');
    return [...new Set([...text.matchAll(/"slug"\s*:\s*"([^"]+)"/g)].map((m) => m[1]))];
  } catch {
    return [];
  }
}

// ---------- repositories ----------
function readRepos() {
  return readJsonIfExists(REPOS_FILE(), { repos: {} }).repos || {};
}

function writeRepos(list) {
  if (!Array.isArray(list)) throw Object.assign(new Error('repos must be a list'), { status: 422 });
  const errors = [];
  const repos = {};
  // Fields the editor does not show (static_commands, ...) are kept as they are.
  const previous = readJsonIfExists(REPOS_FILE(), { repos: {} }).repos || {};
  const MANAGED = ['checkout', 'remote', 'watch'];
  list.forEach((r, i) => {
    const at = `repo ${i + 1}`;
    const name = String((r && r.name) || '').trim();
    const checkout = String((r && r.checkout) || '').trim();
    if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(name)) return errors.push(`${at}: name must be owner/repository`);
    if (repos[name]) return errors.push(`${at}: ${name} is listed twice`);
    if (!checkout || !fs.existsSync(checkout)) return errors.push(`${name}: checkout ${checkout || '(empty)'} does not exist`);
    if (!git.git(checkout, ['rev-parse', '--git-dir'], { allowFail: true })) return errors.push(`${name}: ${checkout} is not a git repository`);
    const kept = Object.fromEntries(Object.entries(previous[name] || {}).filter(([k]) => !MANAGED.includes(k)));
    const entry = { checkout: checkout.replace(/\\/g, '/'), ...kept };
    const remote = String(r.remote || '').trim();
    if (remote && remote !== 'origin') {
      if (!/^[A-Za-z0-9._-]+$/.test(remote)) return errors.push(`${name}: bad remote name`);
      entry.remote = remote;
    }
    if (r.watch === true) {
      entry.watch = true;
    }
    repos[name] = entry;
  });
  if (errors.length) throw Object.assign(new Error(errors.join('; ')), { status: 422 });
  writeJsonAtomic(REPOS_FILE(), { repos });
  return { repos };
}

// ---------- MCP (ticket source) ----------
function readMcp() {
  const cfg = readJsonIfExists(MCP_FILE(), null);
  return cfg && cfg.atlassian ? cfg.atlassian : null;
}

// server: { transport, command, args[], env{}, url, headers{}, tools{} } or null to remove.
function writeMcp(server) {
  if (server === null) {
    if (fs.existsSync(MCP_FILE())) fs.rmSync(MCP_FILE());
    return { removed: true };
  }
  const errors = [];
  const transport = server.transport === 'http' ? 'http' : 'stdio';
  const strMap = (obj, what) => {
    if (obj == null) return {};
    if (typeof obj !== 'object' || Array.isArray(obj)) {
      errors.push(`${what} must be an object`);
      return {};
    }
    for (const [k, v] of Object.entries(obj)) if (typeof v !== 'string' || !/^[A-Za-z_][\w-]*$/.test(k)) errors.push(`${what}.${k}: string values with simple names only`);
    return obj;
  };
  const out = { transport };
  if (transport === 'stdio') {
    if (!server.command || typeof server.command !== 'string') errors.push('command is required for stdio');
    if (server.args != null && (!Array.isArray(server.args) || server.args.some((a) => typeof a !== 'string'))) errors.push('args must be a list of strings');
    Object.assign(out, { command: server.command, args: server.args || [], env: strMap(server.env, 'env') });
  } else {
    if (!/^https?:\/\/\S+$/.test(String(server.url || ''))) errors.push('url must be an http(s) URL');
    Object.assign(out, { url: server.url, headers: strMap(server.headers, 'headers') });
  }
  // Literal secrets in the file are refused: reference ${VAR} from .env.
  for (const [k, v] of Object.entries({ ...(out.env || {}), ...(out.headers || {}) })) {
    if (/token|secret|password|authorization|pat/i.test(k) && v && !/\$\{[A-Za-z_][A-Za-z0-9_]*\}/.test(v)) errors.push(`${k}: put the secret in a setting and reference it as \${NAME}`);
  }
  if (server.tools != null) {
    out.tools = {};
    for (const [k, v] of Object.entries(server.tools)) {
      if (!['issue', 'page', 'search', 'attachments'].includes(k)) errors.push(`tools.${k}: only issue, page, search, attachments`);
      else if (v === null) out.tools[k] = null;
      else if (!v || typeof v.name !== 'string' || !v.name) errors.push(`tools.${k}.name is required`);
      else out.tools[k] = { name: v.name, ...(v.args ? { args: v.args } : {}) };
    }
  }
  if (errors.length) throw Object.assign(new Error(errors.join('; ')), { status: 422 });
  const prev = readJsonIfExists(MCP_FILE(), {}) || {};
  writeJsonAtomic(MCP_FILE(), { ...prev, atlassian: out });
  return { atlassian: out };
}

function readAll() {
  return { env: readEnvSettings(), repos: readRepos(), mcp: readMcp(), models: modelSuggestions(), files: { env: ENV_FILE(), repos: REPOS_FILE(), mcp: MCP_FILE() } };
}

// Adds one repository, keeping the
// others as they are. The same name at the same checkout is a no-op.
function addRepo(name, checkout) {
  const current = readJsonIfExists(REPOS_FILE(), { repos: {} }).repos || {};
  const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
  if (current[name]) {
    if (current[name].checkout && same(current[name].checkout, checkout)) return { repos: current, added: false };
    throw Object.assign(new Error(`${name} is already configured at ${current[name].checkout}`), { status: 409 });
  }
  const list = Object.entries(current).map(([n, r]) => ({ name: n, ...r }));
  list.push({ name, checkout });
  return { ...writeRepos(list), added: true };
}

// Adds or patches ONE repository: validates the name (owner/name) and the
// checkout (an existing git repository), merges the patch into the entry
// and keeps every other field and repository as it is. A null value removes
// that field. Used by `arw project onboard`; the dashboard keeps writeRepos.
const UPSERT_FIELDS = ['checkout', 'remote', 'test_command', 'related', 'static_commands', 'build_deps', 'onboard'];
function upsertRepo(name, patch = {}) {
  const fail = (msg) => {
    throw Object.assign(new Error(msg), { status: 422 });
  };
  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(String(name || ''))) fail(`${JSON.stringify(name)}: name must be owner/repository`);
  for (const key of Object.keys(patch || {})) if (!UPSERT_FIELDS.includes(key)) fail(`${name}: ${key} cannot be set here: only ${UPSERT_FIELDS.join(', ')}`);
  const file = readJsonIfExists(REPOS_FILE(), { repos: {} });
  const repos = { ...(file.repos || {}) };
  const existing = repos[name];
  const entry = { ...(existing || {}) };
  for (const [key, value] of Object.entries(patch || {})) {
    if (value === undefined) continue;
    if (value === null) delete entry[key];
    else entry[key] = value;
  }
  const checkout = String(entry.checkout || '').trim();
  if (!checkout) fail(`${name}: needs a checkout (an existing git repository)`);
  if (!fs.existsSync(checkout)) fail(`${name}: checkout ${checkout} does not exist`);
  if (!git.git(checkout, ['rev-parse', '--git-dir'], { allowFail: true })) fail(`${name}: ${checkout} is not a git repository`);
  entry.checkout = checkout.replace(/\\/g, '/');
  if (entry.remote != null && !/^[A-Za-z0-9._-]+$/.test(String(entry.remote))) fail(`${name}: bad remote name`);
  if (entry.test_command != null && (typeof entry.test_command !== 'string' || /[\r\n]/.test(entry.test_command))) fail(`${name}: test command must be one line`);
  if (entry.related != null && !Array.isArray(entry.related)) fail(`${name}: related must be a list`);
  if (entry.static_commands != null && (!Array.isArray(entry.static_commands) || entry.static_commands.some((c) => !c || typeof c.name !== 'string' || !Array.isArray(c.command) || c.command.some((a) => typeof a !== 'string')))) fail(`${name}: static_commands must be a list of { name, command: [argv] }`);
  if (entry.build_deps != null && (!Array.isArray(entry.build_deps) || entry.build_deps.some((d) => typeof d !== 'string'))) fail(`${name}: build_deps must be a list of repository names`);
  repos[name] = entry;
  writeJsonAtomic(REPOS_FILE(), { ...file, repos });
  return { repos, entry, created: !existing };
}

// Where the settings live (tests point them elsewhere).
function files() {
  return { env: ENV_FILE(), repos: REPOS_FILE(), mcp: MCP_FILE() };
}

module.exports = { redteamExcludedRangesMode, ENV_SETTINGS, ESSENTIAL_KEYS, files, readAll, readEnvSettings, writeEnvSettings, readRepos, writeRepos, addRepo, upsertRepo, readMcp, writeMcp, parseEnvFile, modelSuggestions };
