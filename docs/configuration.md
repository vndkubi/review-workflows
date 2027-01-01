# Configure review behavior

Start with the decision you need to make. Keep credentials, repository maps
and project policies out of Git. Review inputs can include private source.

| I need to… | Start here | Check afterward |
| --- | --- | --- |
| Select a CLI and a model | [Provider setup](setup.md#connect-your-tools) or [restricted payment settings](payment-data.md) | Confirm the selected executor and model before sending code. |
| Limit standard review cost | [Run budgets](#choose-a-run-budget) | Inspect the receipts and any remaining coverage gaps. |
| Teach ARW a project rule | [Repository policy](#shared-and-repository-specific-policy) or [interactive onboarding](#onboard-a-repository) | Check the policy and read the resulting assignments. |
| Understand the selected code | [Indexing](#indexing-and-context-selection) and [flow](#prompt-size-flow-and-review-depth) | Compare the plan with the actual diff and callers. |
| Explain an incomplete review | [Coverage](#validation-and-review-coverage) and [model diagnostics](model-settings.md) | Read the first failed job and its validation errors. |
| Add an optional service | [Integrations](#integrations-and-optional-analysis) | Check what leaves the machine and which credentials the worker receives. |

## Find the setting that controls a run

The [`ENV_SETTINGS` registry](../src/lib/settings.js) defines the keys,
types, defaults and allowed values exposed in **Settings**. The
[example environment file](../.env.example) shows a starter subset.
To inspect a definition without reading any credentials, run this from the
ARW checkout. Replace `ARW_WORKERS` with another key as needed.

```bash
node -e "console.log(require('./src/lib/settings').ENV_SETTINGS.find(s => s.key === 'ARW_WORKERS'))"
```

The [early CLI paths](workflow-architecture.md#two-checks-that-stop-at-the-cli)
for offline checks and stage checks bypass `.env`. A CLI repository preview
also skips it. Pass any required [preview settings](repository-review.md#preview-first)
in the launching environment.

1. For standard reviews, [ARW loads](../src/lib/util.js) `.env` from the ARW checkout,
   or the file named by `ARW_ENV_FILE`. Set this path in the launching
   environment, outside the dashboard registry. Existing process variables win.
   If Settings shows **environment (overrides .env)**, inspect the launching
   shell or service before editing the file again.
2. Apply a [preset](setup.md#set-a-review-budget) before project overrides.
   The preset name records the last choice. Recheck the actual mode, effort
   and call limit after subsequent edits.
3. Change one option and restart ARW after a manual file edit. For an
   existing run, compare the stored `execution` section in `context.json`
   with the [execution manifest](../src/lib/freeze.js). If ARW reports
   drift, refresh the review for the intended revision. Preserve the
   original run evidence.

## Choose a run budget

These settings apply to standard reviews. [Reviewer sessions](reviewer-implementation.md#start-a-session)
have their own limits. The defaults below precede any preset.

| Setting | Default | What it limits |
| --- | --- | --- |
| `ARW_WORKERS` | `4` | Parallel review workers. Choose 1–8 in Settings. Reducing concurrency can reduce simultaneous requests without limiting total calls. |
| `ARW_MAX_CALLS` | `0` | Model calls across planning and review. Zero leaves this cap unset. |
| `ARW_MAX_INPUT_TOKENS` | `0` | Cumulative input across the run. Zero leaves this cap unset. For a single request use the [context guard](model-settings.md#per-request-context-guard). |

For example, if a provider accepts only two simultaneous requests, start
with `ARW_WORKERS=2` and check whether other runs also use that account.
The [driver](../src/lib/driver.js) counts calls in progress and reserves
estimated input before dispatch. With an input cap, missing usage can
stop further work. A budget stop can leave required work incomplete.
Neither limit guarantees a price.

## Shared and repository-specific policy

- `config/policies/checklist.md`: your team's viewpoints. Findings cite ids such as `CK-TX-1`.
- `agents/*.md`: role charters. They are frozen per review, so editing them invalidates older contexts.
- `config/schemas/*.json`: the output contracts.
- `config/projects/<owner>/<name>/`: what one repository adds (`arw project init owner/name`, then
  `arw project check owner/name`). Gitignored: it describes private code.
  - `checklist.md`: `PRJ-<AREA>-<n>` viewpoints. Each needs a `source:` (path:line, ADR, incident) and may
    say when it is asked: `paths:` (globs, `**` spans folders) and `lines:` (`/regex/flags` over changed
    lines). The runtime asks them after the shared ones; a finding cites one as curated_viewpoint authority.
  - `profile.md`: glossary, architecture, hot spots. Shown to every worker, never authority.

  Both are frozen with the review (editing one is drift) and read only from here, never from the reviewed
  checkout, whose files the PR author controls. A malformed checklist stops the review. A local review
  (`arw review --local`) uses `local/<folder name>`. Add a viewpoint when an eval or a kept finding shows
  a defect the shared checklist misses, and put that case in the eval corpus.

## Onboard a repository

Onboarding may execute proposed commands on your host. Review each command
before allowing it. Use `--skip-verify` to skip command verification.
`--dry-run` stops configuration writes and can still involve model calls.

`arw project onboard <dir | owner/name> [--name owner/name] [--dry-run] [--yes-run] [--skip-verify] [--force]`
brings a new repository (Maven, Gradle, Python, Node, Go, ...; one repository or several) under review. It is
interactive and stops at a human gate:

1. **Recon** (no model call): build files, modules, the commands CI runs, suspected internal dependencies
   (same organisation, VCS or path dependencies), API endpoints and outbound calls, read from git objects.
2. **Questions**, only what the code cannot say: for each suspected internal dependency, the local path of its
   source repository and whether it must be built from source first (it is then recon'd, built first and
   registered too); which web, mobile or other repositories call this one, and at which refs (`HEAD`, `v3.2`);
   build flags, and which CI variables (names only, never credentials) a local build needs.
3. **Verify** on the host: the model proposes ONE command per answer (`mvn -pl <mod> -am` with one test, one pytest
   file, ...), you answer `[Y] run / [e] edit / [s] skip / [q] quit` before each (`--yes-run` skips the question),
   the runtime runs it with secrets removed (`GH_TOKEN`, `JIRA_*`, `OPENAI_API_KEY`, ... never reach it) and the
   JDK the host plan picked. A failure goes back as a summary of at most 4 KB; four commands at most. A command
   with shell chaining, a deletion or a git call is refused, and one that changes a tracked file is not a
   verification. The result is `VERIFIED`, `SKIPPED` or `UNVERIFIED`, never a silent pass.
4. **Synthesis**: a `profile.md` (at most 150 lines and 6 KB) and up to ten `PRJ-*` viewpoints that the shared
   `CK-*` checklist does not already cover, plus linters (`static_commands`) this host has. The runtime rejects a
   draft whose schema, size or checklist does not parse, or that cites a `path:line` HEAD does not have.
5. **Gate**: the preview shows the `config/repos.json` entry, `profile.md`, `checklist.md` and the verification
   status; only `Approve & write? [y/N]` writes them. `--dry-run` stops before. Drafts, logs and receipts stay
   under `runs/onboard/<owner>__<name>/`. An existing project policy is replaced only with `--force`.

The entry gets `related` (`{ "repo": "acme/common", "role": "upstream" }`, `{ "repo": "acme/web", "role":
"downstream", "refs": ["HEAD", "v3.2"] }`), `build_deps` and an `onboard` record (status, verified command, head).
Every refs entry is resolved to a sha; impact analysis reads the first one.

## Indexing and context selection

- `ARW_INDEX_CACHE=on|off` (default `on`) controls persistent indexing. The impact analysis cache under `runs/cache/brain/` uses the resolved Git common directory, indexer version, repository-relative path and blob ID. Linked worktrees can share unchanged entries. A move or rename needs a fresh index because module names, language and file roles can change.
- `ARW_COCHANGE_COMMITS` (default `300`, `0` = off): git-log window for evolutionary coupling partners and fix-churn hotspot scoring.
- `ARW_AST_ENGINE=auto|structural|ast-grep|ctags` (default `auto`): Tier 0 built-in polyglot parser (Java, Python, TS/JS, Go, Kotlin, Swift, Rust) with optional Tier 1 host CLI refinement (`ARW_AST_GREP_BIN`, `ARW_CTAGS_BIN`); Engine Tier Tags (`T0`/`T1`/`T3`/`X`) appear on the report.
- `ARW_MAX_CALLEE_CARDS` (default `12`, `0` = off): compact zero-build Callee Contract Cards from repo/upstream indexes, Java `~/.m2` `-sources.jar`/`javap`, `.d.ts`/`.pyi`, and wire schemas (`.proto`/`.graphql`/OpenAPI).
- `ARW_MAX_TESTS_PER_SOURCE` (default `4`, `0` = unlimited): cap on loose `name`/`reference` test matches rendered per source file in `evidence-pack.txt` (100% of `changed_in_pr` and `call`/`name+call` tests are always shown; `static.json` keeps the full list; omitted counts are reported as `(+N more in static.json)`).
- `ARW_COALESCE_UNITS=on|off` (default `on`): deterministically coalesce tiny low-risk micro-units on large PRs (`>12` substantive units) by impact/co-change coupling, directory proximity, and low-risk 1-file tail while keeping high-risk (`risk >= 100`), lead-bearing, review-item-bearing, and `>=4`-file units untouched.
- `ARW_MAX_LEADS_PER_UNIT` (default `15`, `0` = off): added-line static/secret/CI leads assigned for explicit LLM triage (`triaged_out` leads remain visible in the report).
- `ARW_STRUCTURAL_LEADS` (default `on`, or `off`): built-in zero-token structural/contract & security lead detectors (cross-file/same-file nullable callee dereference & chained nullable dereference via Callee Contract Cards, falsy-zero `.get()`, `zip(..., dict.values())`, undeclared Python serializer `validated_data` keys, semantic `*ById`/`*ByName` argument mismatches, Spring `@Transactional`/`@Async` proxy self-invocation, Python `Optional` unchecked attribute dereferences, ReDoS nested quantifiers, loop string rescans, unused newly added private methods, plus `arw.sec.sql-concat`, `arw.sec.cmd-injection`, and `arw.sec.tls-verify-disabled`) routed through `lead_verdicts` triage.

## Validation and review coverage

- `ARW_REDTEAM_STRICT` (default `on`, or `off`): requires `FINDING_STANDS` (and `FINDING_WITHDRAWN`) red-team rebuttals to quote independent code outside the finding's own lines (caller, callee, guard, config, or enclosing context) rather than merely re-quoting the claim.
- `ARW_REDTEAM_ACTION=withdraw|flag` (default `withdraw`): moves `FINDING_WITHDRAWN` findings to Withdrawn (`flag` keeps them open as disputed). `ARW_UNRESOLVED_BLOCKS=off|on` (default `off`): demotes `UNRESOLVED` findings to the non-blocking `question` bucket instead of blocking merge. `ARW_TEST_PATH_NONBLOCKING=on|off` (default `on`): demotes findings whose reviewed code evidence sits 100% in test/test-framework/spec paths (excluding secret leaks) to the non-blocking `question` bucket.
- `ARW_SMART_W3=on|off` (default `on`): prioritizes `SINGLE_PASS` findings first in W3 red-team rebuttal and skips redundant W3 on clusters already corroborated by both `>=2` voters and a static tool lead.
- `ARW_IMPLICIT_SPEC=on|off` (default `on`): mines 0-token implicit codebase spec facts (single-currency / missing-owner negative guardrails, sibling endpoint parity, entity nullability, recent `fix:` commits) into `evidence-pack` and W3 rebuttals.
- `ARW_SINGLE_PASS_BLOCKS=off|on` (default `off`): routes speculative `SINGLE_PASS` findings (only 1 vote despite `>=2` independent reviewers reading that file, no static tool hit, not Class I deterministic, not an `F*` flow defect) into the non-blocking `needs_verification` bucket instead of blocking merge.
- `ARW_EVAL_REPO_MAP` (optional): maps eval case `repo` paths or basenames to local clones (e.g. `payment-api=D:\src\payment-api;billing=D:\src\billing` or JSON) without modifying `evals/cases/*.json`.
- `ARW_TRUST_TIER_INLINE=on|off` (default `on`): posts `CORROBORATED` and W3-verified `SINGLE_PASS` findings inline on GitHub while routing unverified `SINGLE_PASS` / `UNPROVEN` defects to the review body's `Needs verification` section.
- `ARW_PLAIN_REVIEW=off|on` (default `off`): P0 whole-PR prose review + conversion unit (`off` = pipeline units only).
- `ARW_HUNT_SCOPE=top-risk|all` (default `top-risk`): on large PRs (`>ARW_VIEWPOINT_FILES`) when `ARW_PLAIN_REVIEW=on`, runs 1 risk-focused `V0` over the top-`ARW_VIEWPOINT_FILES` riskiest files (`all` splits into `V0_1..V0_k`).
- `ARW_STREAM_W3=on|off` (default `on`): runs eligible `W3` blind red-team rebuttals inside the same `ARW_WORKERS`-bounded pool as `W1` packets so idle workers run rebuttals during slow `W1` tails.

## Prompt size, flow and review depth

- `ARW_PROMPT_DIET=on|off` (default `on`), `ARW_UNIT_EVIDENCE_CHARS` (default `8000`, `0` = off): compacts large evidence-pack overviews in the shared prompt prefix, appends a scoped per-unit evidence slice at tail, omits duplicated JSON Schema when native `--output-schema` is active, and keeps blind rebuttal prompts minimal.
- `ARW_UNIT_DOSSIER_CHARS` (default `24000`, `0` = off), `ARW_FLOW_DOSSIER_CHARS` (default `32000`, `0` = off): appends a head-numbered scoped unit dossier (diff hunks + assigned caller/lead/flow snippets; on full-flow `F*` units also includes entity/controller siblings, async consumers, and global guards) to substantive `B*`/`T*`/`O*`/`F*` unit prompts after the shared prefix (never `P0`/`V0`).
- `ARW_FULL_FLOW=auto|on|off` (default `auto`), `ARW_PARALLEL_FLOW=on|off` (default `on`), `ARW_FLOW_MAX_ENTRYPOINTS` (default `5`), `ARW_FLOW_MAX_HOPS` (default `5`), `ARW_FLOW_FORWARD_HOPS` (default `3`), `ARW_FLOW_INVARIANTS=on|off` (default `on`): traces changed declarations up to 5 hops (with bounded DI interface resolution) back to HTTP/event/scheduled entrypoints, walks forward down to downstream DB/outbox/HTTP/cache sinks (`in_tx` / `outbox_guarded`), extracts global security/middleware guards, cross-repo downstream consumers, base->head flow deltas, unchanged hop contract summaries, async topic consumers, and entity-anchored siblings; emits 4 zero-token Wave 4 flow-invariant leads into `lead_verdicts` and spawns up to 2 full-flow units (`F1`, `F2`) or 1 top-2 witness unit when fan-out exceeds the cap (persisted in `flow-graph.json`, running in parallel W1 with streaming W3 by default unless `ARW_PARALLEL_FLOW=off`).
- `ARW_HOTSPOT_VOTE=on|off` (default `on`): runs a parallel reversed-order 2nd-pass technical vote (`<unit>_vote`) on the `#1` boosted multi-file hotspot unit inside `W1` for consensus corroboration.
- `ARW_HOTSPOT_REHUNT=off|on` (default `off`): opt-in `high`-effort 2nd-pass mask-and-rehunt packet (`<unit>_rehunt`) on the `#1` highest-risk boosted substantive unit when it found `>= 1` defect, with prior findings masked out.
- `ARW_PREEXISTING_MIN_SEVERITY=P1|P2|P3|P4` (default `P2`), `ARW_PREEXISTING_MAX` (default `3`): filters and caps non-blocking `Advisory: Pre-existing in touched flow` items in published GitHub PR reviews (prioritizing touched-flow P1/P2 findings; full list remains in `report.md`).
- `ARW_STRICT_SPEC_DIMENSIONS=on|off` (default `on`): blocks `ARW_AUTO_APPROVE_SPEC=1` when deterministic missing-dimension checks flag `money` or `security` gaps.
- `ARW_EVAL_TIMEOUT_MS` (default `3600000`): per-case timeout (ms) for `arw eval run` and `arw eval resume <run>`.
- `ARW_REFACTOR_LINT_GATE=on|off` (default `on`): re-run linters on refactor suggestions and reject any suggestion introducing a new hit.
- `ARW_SESSION_RESUME=on|off` (default `on`), `ARW_MAX_RESUME_ATTEMPTS` (default `2`), `ARW_NETWORK_STALL_MS` (default `180000` first-byte / pre-command), `ARW_REASONING_STALL_MS` (default `600000` active deep-reasoning/post-command), `ARW_MAX_NETWORK_RETRIES` (default `3`), `ARW_NETWORK_BACKOFF_MS` (default `5000`), `ARW_PROVIDER_BREAKER` (default `5`), `ARW_PROVIDER_BREAKER_COOLDOWN_MS` (default `60000`), `ARW_LIVE_PROGRESS=on|off` (default `on`): session-resumable codex workers (continuing `codex exec resume <thread_id>` in explicit `read-only` sandbox on timeout/stall/network/silent turn), two-phase stall watchdog, jittered transport retries, shared in-process provider circuit breaker, and live command/turn progress logging.

## Integrations and optional analysis

- `ARW_TICKET_RESEARCH=auto|on|off` (default `auto`), `ARW_KB_PREFIX_SPACES` (e.g. `PAY:PAYMENTS|BILLING,AUTH:SEC,*:ENG`), `ARW_RESEARCH_MAX_PAGES` (default `6`): prefix-routed MCP knowledge-base research stage between ticket `intake` and `requirements` (also supports multi-MCP `research.sources[]` entries in gitignored `config/mcp.json`). The model proposes keyword queries; the trusted harness queries matching MCP servers, redacts secrets, and saves quotable `evidence/kb-<source>-<id>.md` files.
- `ARW_PROXY_ROUTES` (e.g. `http://corp-proxy:8080,DIRECT`), `ARW_PROXY_ALLOW_HOSTS`: opt-in loopback (`127.0.0.1`) HTTP `CONNECT` failover relay for LLM worker calls only (TLS end-to-end, strict provider host allowlist).
- `ARW_SOLUTION_ADVISOR=off|on` (default `off`): opt-in non-blocking post-review lane proposing structured remediation options (`minimal_patch`, `refactor`, `contract_change`, `design_change`), effort/risk trade-offs, plan steps, and follow-up PR guidance per standing defect cluster in `report.md` without altering the verdict.
- `ARW_RUNTIME_GROUNDER=on|off` defaults to `on`. ARW can recover some damaged quotes against pinned source without another model call. Reviewed file rows need a citation from the reviewed repository. Explicit diff anchors and verifiable quotes can establish coverage. The first hunk or a matching identifier alone cannot replace an invalid citation. See [how ARW checks quotes](architecture.md#finding-evidence).
- `ARW_GRAPH_PLANNER=auto|on|off` (default `auto`), `ARW_MAX_COMMUNITIES` (default `6`), `ARW_MAX_COMMUNITY_FILES` (default `14`): 0-token size-bounded graph community planner (caller/flow/local-import/cochange/dir cohesion) replacing the `W0` LLM planner on PRs without a confirmed formal SPEC, capping large PRs to disjoint communities (`0` seams).
- `ARW_SKIP_SYNTHESIS=on|off` defaults to `on`. Standard reviews can skip the coordinator model job and use the runtime decision in `validation.json` and `report.md`. Set `off` to allow synthesis where the mode supports it. Single-agent review skips synthesis. Reviewer sessions require it.
- `ARW_GRAPH_MCP=on|off` (default `on`): attaches the local read-only `arw-graph-mcp` stdio server (`arw_list_files`, `arw_read_lines`, `arw_diff_hunk`, `arw_find_callers`, `arw_find_callees`, `arw_flow_trace`, `arw_schema_facts`, `arw_scoped_grep`) to `codex` workers under `--ignore-user-config` and read-only sandbox with `readOnlyHint: true`.
- `ARW_BRAIN_BACKEND=auto|sqlite|pack` defaults to `auto`. The [repository index](../src/lib/repo-brain.js) uses `node:sqlite` when available. Both `auto` and `sqlite` fall back to the compact pack if the runtime cannot load SQLite. Choose `pack` to request it directly. See [supported Node.js releases](setup.md#choose-an-installer).
- `ARW_JAVA_AST_SCOPE=auto|scoped|all` defaults to `auto`. `ARW_JAVA_AST_SCOPE_MAX` defaults to `1500`. See [Java semantic analysis](java-ast-analysis.md) for compiler requirements and fallbacks.
- `ARW_SCHEMA_READER=on|off` (default `on`), `ARW_ORACLE_CARDS=on|off` (default `on`): zero-token Liquibase XML / SQL DDL / Prisma constraint reader and asymmetric positive-evidence oracle cards in `W3` blind red-team prompts (absence of static callers never auto-dismisses findings).

[Documentation index](README.md)
