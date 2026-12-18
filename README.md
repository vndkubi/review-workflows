# agent-review-workflows

ARW reviews GitHub pull requests and local Git changes against source code,
tickets and team rules. It produces a Markdown report with findings, cited
lines and gaps in coverage. You can inspect the same evidence in a local dashboard.

A model proposes findings. The Node.js runtime checks their evidence against a
pinned revision. You decide which findings to submit.

[Business checks, handoff and offline cost measurement](docs/assurance.md)

## Quickstart

Choose whichever starting path fits your setup (each path works independently; Node.js 20+ and Git are enough for `demo` and `check --offline`, and there are no npm dependencies). Replace `../payment-api` with a local Git checkout. See [installation](docs/setup.md) for a new machine or a custom provider.

```bash
node src/cli/arw.js demo
node src/cli/arw.js check --offline --local ../payment-api
node src/cli/arw.js setup --check
node src/cli/arw.js setup --preset fast
node src/cli/arw.js review --local ../payment-api --mode staged
```

- **Demo (`arw demo`):** Launches an isolated, read-only local dashboard on a synthetic PR (finding, verified quote, duplicate cluster, rebuttal withdrawal, coverage gap, unapproved gate) with zero model calls and zero host data; press `Ctrl+C` to stop and clean up.
- **Offline (`arw check --offline`):** Runs zero-model, zero-network deterministic leads (secrets, structural/security rules, disabled tests, possible JS/TS assertion removals, test impact, optional local linters) in `--format summary`, `--format agent-json` or `--format github-summary` without mutating the repository.
- **Model-assisted (`fast` or `thorough`):** `setup --check` separates offline readiness from model readiness. Use `--preset fast` (single-agent, low effort, 20-call cap) for quick local reviews, or `--preset thorough` (full multi-agent waves: units, seams, red team, synthesis, high effort, 120-call cap) as the deeper alternative. `review` sends context to your configured model and writes `report.md` (inspectable via `node src/cli/arw.js ui` at `http://127.0.0.1:8787`). Untracked files are outside the staged snapshot.

To check staged changes on commit, run `node scripts/hooks/offline-pre-commit.js --install --repo ../payment-api` from ARW. Use `--uninstall` to remove it. The hook points to this ARW checkout and refuses existing user hooks or a custom `core.hooksPath`. It warns by default. Set `ARW_PRECOMMIT_STRICT=1` to block only actionable leads. Test coverage hints and gaps alone never block. Expand Test Coverage Hints in `github-summary` or use `--format agent-json` for every path in `test_impact.sources_without_matching_tests`. In `arw.check.v1`, `leads_total` includes both tiers. Use `summary.actionable_leads_total` for blocking and `summary.coverage_hints_total` for hints. A reference match is a textual link to a test, not proof that it ran.

The [GitHub Actions example](docs/examples/arw-offline-check.yml) uses ARW from the trusted base revision and treats PR files as data. It disables external linters and reports coverage gaps in the job summary. For another repository, set the tool checkout's `repository` to `vndkubi/review-workflows` and its `ref` to a trusted commit containing this format.

For a PR, sign in with `gh auth login`, [map the local clone](docs/setup.md#map-the-repository-before-your-first-pr)
and run `node src/cli/arw.js review --repo your-org/payment-api --pr 123`.

To review one PR locally, open **New review** in the dashboard and select
**Reviewer mode (pilot)**. Enter the PR number, check the limits and start
the session. You decide whether to approve the report. The decision stays
on your machine. A push to the PR won't start another review.
See the [Reviewer guide](docs/reviewer-implementation.md),
[experimental profiles and task benchmarks](docs/reviewer-experiments.md) and
[results from two Appsmith PRs](docs/reviewer-results.md).

## Codex BYOK and missing packet fields

ARW requests JSON in the prompt and validates it locally by default for all
models. With native schema off, Codex uses targeted packet completion by
default. A BYOK configuration can explicitly select both defaults.

```dotenv
CODEX_MODEL=DeepSeek-V4.1-Flash
CODEX_OUTPUT_SCHEMA=0
ARW_PACKET_COMPLETION=targeted
```

Set `CODEX_OUTPUT_SCHEMA=1` to opt in to native structured output. Existing
explicit settings still apply. Only when enabled, you can exclude models with
`CODEX_OUTPUT_SCHEMA_OFF_FOR=GLM-5.3,DeepSeek-V4.1-Flash`. Names are
comma-separated, trimmed and case-insensitive. The provider doctor checks
tools and schema together only for models configured for native schemas.
It makes real model calls.

`ARW_PACKET_COMPLETION` defaults to `targeted`. Codex review and
rehunt packets without native schema can omit runtime identity, empty
unassigned verdict lists and a unique coverage ID. The runtime requests
only the missing rows when a coverage list is incomplete. It preserves
existing rows, checks each new ID against the unit and validates the entire
packet again. A coverage `verdict` is treated as `disposition` only when
the latter is absent and the value is exactly `reviewed` or `unverified`.
Other missing fields are requested by path when unambiguous.
With `ARW_EVIDENCE_REPAIR=targeted` (default `off`), inline Codex targeted
completion can also replace only the affected `evidence_links` for isolated
graph ID or quote binding errors. Candidate indices show location matches.
The reviewer still decides relevance. The runtime preserves known references,
revalidates the complete packet and stops as incomplete if repairs run out.
Other failures use
the existing full repair budget. Review obligations, evidence validation and
human gates stay in force. Two consecutive placeholder responses without
evidence or tool activity stop a job as `INCONCLUSIVE`. Two such jobs stop
additional packet dispatch for that model and effort within the batch.

After a repair, findings with valid quotes but no graph support remain visible
with a NO_GRAPH_SUPPORT warning unless the graph is inapplicable or disabled.
This warning alone never triggers another call. Calls shows separate stage and
attempt totals. Observed MCP response sizes are bytes, not token estimates.

Inline Codex targeted completion supports two independent opt-ins.
`ARW_EVIDENCE_REFS=index` (default `id`) lets a worker use unit-local
`@0`, `@1`, ... in supports and counter_evidence. The runtime resolves these
against the frozen unit before validation. MCP and stored packets use the
original IDs. Source indices still refer to quotes within a finding.
**Per-request context guard.** `ARW_CONTEXT_GUARD=observe` (default) preserves
prompts. Use `enforce` to prevent requests over the estimated input limit.
Set `ARW_CONTEXT_WINDOW_TOKENS` to the verified window for the executor
(use the smallest supported window when sharing settings between models).
Subtract `ARW_CONTEXT_SAFETY_PERCENT` (20), `ARW_CONTEXT_OUTPUT_RESERVE` and
`ARW_CONTEXT_OVERHEAD_TOKENS` (both zero by default). An independent
`ARW_CONTEXT_MAX_INPUT_TOKENS` can tighten this limit. Zero leaves a limit unset.
Unknown windows produce a warning and allow calls within any explicit cap.
The estimate uses UTF-8 bytes divided by three, including native schema.
Images, hidden instructions and resumed session history require extra headroom.
Billed cumulative input is not a measure of peak context. Provider context
rejections stop identical retries even in observe mode. Inspect Calls and
`context-events.jsonl` for estimates. Run `node scripts/bench-context.js` offline
on saved prompts. The benchmark groups PRs with approved inputs separately
from diff-only reviews, labels approximate section sizes by paragraph heading,
and reports context accounting p95/p99. Its 12,000-fact stress case measures
only the semantic portion of each leaf. It excludes repeated instructions,
schema, model output and seam costs. Changing guard settings requires
refreshing frozen reviews.

In enforce mode, `ARW_SEMANTIC_DELIVERY=compact` uses a reversible table when
it saves input. The default `inline` also tries compact delivery on overflow.
Use `hybrid` with Codex graph MCP for optional supporting details via
`arw_semantic_get`. Required facts stay inline. Without the tool the runtime
falls back to compact or inline. `ARW_CONTEXT_MAX_RECOVERY` (1, range 0-2)
bounds smaller fresh retries after a provider rejects a review prompt.
Each actual call counts against run limits.

**Automatic splitting** is opt-in. Use `ARW_CONTEXT_GUARD=enforce` and
`ARW_CONTEXT_SPLIT=auto` to partition independent review units. The defaults
are `ARW_CONTEXT_SPLIT_MAX_DEPTH=3` and `ARW_CONTEXT_SPLIT_MAX_CHILDREN=8`.
A frozen split plan records initial cuts. Further rejected units use
`context-recovery.json` in the revision. Resume re-derives assignments from
frozen inputs. Each pair of leaves needs a technical seam, so eight leaves
can add 28 seam jobs. Set a run call budget before enabling this on large PRs.
Streaming rebuttals and cross-revision carry-over are disabled for split runs.
A partially accepted multi-role unit, a single indivisible hunk or an oversized
seam stays incomplete. Check `coverage-ledger.json` and Diagnostics / Calls.
Validated obligations mean accepted packet assignments, not proof of execution.

See [offline context experiments](docs/context-lab.md) for the ten opt-in
settings, paired fixture measurements and their limits. In shadow mode,
Diagnostics / Calls distinguishes verified obligations from validated packets.

`ARW_CONTEXT_COMPACTION=compact` (default `off`) factors out shared graph
fields and sends only affected findings for isolated evidence repairs when
smaller. The runtime checks the patch against the full protected draft.
In Reviewer packets, this setting also shares repeated Java target lists.
Each link retains its source, kind and confidence. ARW uses the original
edges unless expansion matches the entire ordered list byte for byte and
the new text including instructions is smaller.
Receipts expose `evidence_format` with byte counts and mapping diagnostics.
See [Evidence repair diagnostics](docs/evidence-repair.md) for the before/after
comparison, legacy receipt limits and offline experiments.
Use `node scripts/phase4-replay.js` with the saved local pilot runs to
compare the four settings offline. Byte reductions do not measure billing.

`ARW_MCP_COMPACTION=off` (default), `grep`, `read` or `both` controls
per-response formatting in the frozen graph MCP server. Grouped grep uses
`FILE path` followed by `:number:match` or `-number-context`. Numbered
reads marked `[N|code]` start the exact source immediately after the pipe.
The server keeps existing caps and falls back to original text unless the
result is smaller and decodes exactly. It emits aggregate [MCP_COMPACTION]
counters on stderr at normal shutdown. Use `node scripts/phase4-d3-replay.js`
with the local study artifacts to compare text and serialized payload sizes.

`ARW_EVIDENCE_CONTRACT_CLARITY=2a0` separates code counter-quotes, static graph IDs
and prose in review and repair prompts. The default is `off`. Changing the mode
requires a fresh context. The schema and validation rules stay the same.

`ARW_REDTEAM_EXCLUDED_RANGES=on` lists distinct reviewed-code ranges in blind W3
prompts when strict validation is enabled. It shares no additional quotes,
severity, votes or reviewer metadata. The default is `off`. Changing this mode
requires a fresh context. Resume evaluations with the original mode. Strict
rebuttal validation stays unchanged.

`ARW_JSON_RECOVERY=off` (default), `shadow` or `on` controls a fallback for
one complete object with up to eight redundant trailing closing brackets or braces.
For a targeted Reviewer first pass it also handles one extra closing brace
immediately before the end of a finding's evidence array, after a code citation.
It can also remove two extra braces immediately before the next object when
both follow byte-identical code citations in a finding and its own verification.
Recovery modes are mutually exclusive. The parser preserves strings, sources and verdicts.
Shadow records validation only. On uses the normal validation and repair gates.
Raw attempts stay unchanged. Changes to frozen runtime files require a refresh
of older review contexts.

Separately, a targeted first-pass technical Reviewer packet can fill a missing
finding `items` with `[]` when the frozen context contains no grading inputs.
A missing verification file can reuse a single primary citation in that finding
only for a duplicated directory sequence with identical line range, quote and
frozen source text. The complete packet must pass validation. See `filled_fields`
and `reviewer_verification_path` in the receipt.

Inspect `receipts.json` for schema and completion modes, filled fields,
repair reasons and repair output bytes. Drafts and diagnostics stay under
each attempt directory. An explicit `ARW_PACKET_COMPLETION=legacy` still
requests full rewrites. Remove that override to use the default.
Changes to the runtime or execution settings require a fresh frozen context.

### Rebuttal calibration

`ARW_REBUTTAL_CALIBRATION` defaults to `off`. Use `shadow` to record
proposals and cluster alerts in validation.json while retaining the original
decisions. With `on`, a P1/P2 defect whose direct rebuttal confirms reachability,
PR introduction and harm but lacks a repository contract goes to Needs
verification. Stronger blocking policies still apply. The dashboard, report
and draft preview highlight independent conflicting verdicts and repeated
withdrawals of reachable PR changes. A warning never proves a defect or
approves a review. Older reviews without all four gates keep their decisions.

For a local, model-free comparison, run
`node scripts/rebuttal-calibration-benchmark.js --baseline`, then repeat
without `--baseline` on the same snapshots. Output goes to
`_study/rebuttal-calibration/`. This replays stored metadata only.

## From spec text to review items

Suppose a ticket says “Waive the fee for totals above 100.” A reviewer needs
to check exactly 100 as well as 101. ARW turns declared rules into decision
tables and boundary cases. You can approve or reject the spec before using it
to grade a change. Without an approved ticket, check the report's source of intent.

```text
Ticket or PR intent -> rules and boundary cases -> SPEC decision
Git base and head   -> change and caller evidence -> review plan
Review inputs       -> frozen snapshot -> workers -> validation -> report
GitHub PR           -> preview -> pending review -> human submission
```

## Experimental review quality

`ARW_QUALITY_MODE` defaults to `standard`. Use `shadow` to record proposed checks without scheduling extra jobs. The opt-in `deep` multi-agent mode can increase model calls substantially. `ARW_QUALITY_STAGE` selects `flow`, `verify` or `full` (default). Refresh frozen contexts after changing either setting. See [offline quality analysis and pilot gates](docs/review-quality.md).

## Documentation

| I want to | Start here |
| --- | --- |
| Install ARW or configure a provider | [Setup](docs/setup.md) · [Assistant runbook](AI-SETUP.md) |
| Understand the system and trace a finding | [Architecture and execution](docs/architecture.md) |
| Review a ticket, branch or PR and publish a draft | [Reviewer guide](docs/review.md) |
| Configure project rules, budgets and analysis | [Configuration](docs/configuration.md) |
| Trace callers or search outside a diff | [Flow, Impact and Explorer](docs/flow-impact-explorer.md) |
| Investigate a finding and its behavioral impact | [Finding workspace and evidence graph](docs/behavioral-impact.md) · [Observable outcomes and signed runs](docs/behavioral-impact.md#from-a-write-to-an-observable-outcome) |
| Interpret compiler evidence and limitations | [Java semantic analysis](docs/java-ast-analysis.md) |
| Compare reviewers and investigate misses | [Evaluation](docs/evaluation.md) · [Diagnostics](docs/eval-diagnostics.md) |
| Test hypothesis review and approved feedback hints | [Hypothesis and feedback experiments](docs/hypothesis-feedback.md) |
| Revisit Java experiments | [Experiment methods and results](docs/java-execution-review.md) |
| Contribute to ARW | [Working agreement](AGENTS.md) · [Hooks](docs/hooks.md) · [Skill design history](docs/skill-candidates.md) |

## Verify a checkout

Use `npm run test:fast` for a development subset. Run the full `npm test` before acceptance or commit.

Run `npm test` for the offline suite or `node src/cli/arw.js --help` for available
commands. `npm run doctor` makes a live model call. Keep the dashboard on loopback
and keep `runs/` private. Reports and prompts can contain source code and ticket text.
