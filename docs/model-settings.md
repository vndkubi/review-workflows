# Model output, repair and context limits

Find the first failed attempt in **Calls**. Open its `receipts.json` entry
in the [matching revision](architecture.md#run-layout). Record the executor,
model, error and attempt number before changing anything. For a first review,
follow [provider setup](setup.md#connect-your-tools).

| Symptom | Inspect first | Decision |
| --- | --- | --- |
| A Codex worker uses the wrong provider | [Gateway profile](#codex-workers-on-an-internal-gateway) and [effective settings](configuration.md#find-the-setting-that-controls-a-run) | Confirm which configuration the worker may load. Restricted jobs use [payment isolation](payment-data.md). |
| The answer parses but fields are missing | [Packet completion](#codex-byok-and-missing-packet-fields) and [evidence references](#evidence-references) | Check required rows and quote bindings before changing the output format. |
| The provider rejects one large request | [Context guard](#per-request-context-guard) and [splitting](#splitting-large-requests) | Verify the actual window and identify an indivisible unit or an oversized seam. |
| A run exhausts calls or input tokens | [Run budgets](configuration.md#choose-a-run-budget) | Account for planning, retries and repairs before increasing a cap. |
| A response contains malformed JSON | [Recovery](#json-recovery) | Check the raw attempt and the validation result separately. |
| Reviewers disagree about a defect | [Rebuttal calibration](#rebuttal-calibration) | Inspect the original code and the disputed condition. |

The [settings registry](../src/lib/settings.js) defines dashboard defaults
and accepted values. Check the frozen execution settings when investigating
an older report. Replaying a request can consume additional model calls.

## Codex workers on an internal gateway

For an ordinary [Codex BYOK job](../AI-SETUP.md#step-3b-codex-with-your-own-provider-key-byok),
set `CODEX_USE_USER_CONFIG=1` and select the
gateway with `model_provider` in the user's `config.toml`. Set `CODEX_MODEL`
to the gateway model. If the provider is selected by a named profile, set
`CODEX_PROFILE=corp` and put the selection in `corp.config.toml` in the same
directory. Leave `CODEX_PROFILE` unset for a base configuration. Fresh and
resumed jobs check that the selected profile exists and matches the worker
copy before starting Codex. Restricted payment jobs use the separate
[payment BYOK configuration](../AI-SETUP.md#payment-byok) and ignore profiles.
If the provider controls reasoning effort, set `CODEX_EFFORT=managed` after
applying a preset. For ordinary [Copilot jobs](setup.md#use-github-copilot-cli),
check the worker credentials and model selection instead of editing Codex profiles.

ARW disables Codex plugins, apps, analytics, startup update checks and web
search for all Codex model jobs. This avoids plugin synchronization with
GitHub and ChatGPT even when the model provider is local. It is not a network
firewall. Review any custom MCP servers, hooks and provider settings separately.
Fetching a remote PR still requires access to its host.

## Codex BYOK and missing packet fields

ARW requests JSON in the prompt and validates it locally by default for all
models. With native schema off, Codex uses targeted packet completion by
default. A BYOK configuration can explicitly select both defaults.

```dotenv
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
Other failures use the existing full repair budget.
Review obligations, evidence validation and
human gates stay in force. Two consecutive placeholder responses without
evidence or tool activity stop a job as `INCONCLUSIVE`. Two such jobs stop
additional packet dispatch for that model and effort within the batch.

After a repair, findings with valid quotes but no graph support remain visible
with a NO_GRAPH_SUPPORT warning unless the graph is inapplicable or disabled.
This warning alone never triggers another call. The Calls view shows separate stage and
attempt totals. The MCP response sizes are in bytes.

## Evidence references

`ARW_EVIDENCE_REFS=index` (default `id`) lets a worker use unit-local
`@0`, `@1`, ... in supports and counter_evidence. The runtime resolves these
against the frozen unit before validation. MCP and stored packets use the
original IDs. Source indices still refer to quotes within a finding.

## Per-request context guard

`ARW_CONTEXT_GUARD=observe` (default) preserves
prompts. Use `enforce` to prevent requests over the estimated input limit.
Set `ARW_CONTEXT_WINDOW_TOKENS` to the verified window for the executor
(use the smallest supported window when sharing settings between models).
Subtract `ARW_CONTEXT_SAFETY_PERCENT` (20), `ARW_CONTEXT_OUTPUT_RESERVE` and
`ARW_CONTEXT_OVERHEAD_TOKENS` (both zero by default). An independent
`ARW_CONTEXT_MAX_INPUT_TOKENS` can tighten this limit. Zero leaves a limit unset.
Unknown windows produce a warning and allow calls within any explicit cap.
The [estimator](../src/lib/context-budget.js) adds the prompt and serialized
schema sizes in UTF-8 bytes, divides by three and rounds up.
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

### Example of a request limit

Suppose the provider supports a 100,000-token window. With a 20% margin,
an 8,000-token output reserve and 2,000 tokens for overhead, 70,000 tokens
remain for input. An explicit input cap of 60,000 lowers that ceiling to
60,000. These numbers illustrate the calculation.

```dotenv
ARW_CONTEXT_GUARD=observe
ARW_CONTEXT_WINDOW_TOKENS=100000
ARW_CONTEXT_SAFETY_PERCENT=20
ARW_CONTEXT_OUTPUT_RESERVE=8000
ARW_CONTEXT_OVERHEAD_TOKENS=2000
ARW_CONTEXT_MAX_INPUT_TOKENS=60000
```

At an estimated 61,000 input tokens, **observe** records `OVERSIZED`
and still permits dispatch under this guard. **Enforce** blocks that
request. Other limits can still stop the job in either mode.

In enforce mode, `ARW_SEMANTIC_DELIVERY=compact` uses a reversible table when
it saves input. The default `inline` also tries compact delivery on overflow.
Use `hybrid` with Codex graph MCP for optional supporting details via
`arw_semantic_get`. Required facts stay inline. Without the tool the runtime
falls back to compact or inline. `ARW_CONTEXT_MAX_RECOVERY` (1, range 0-2)
bounds smaller fresh retries after a provider rejects a review prompt.
Each actual call counts against run limits.

## Splitting large requests

Automatic splitting is opt-in. Use `ARW_CONTEXT_GUARD=enforce` and
`ARW_CONTEXT_SPLIT=auto` to partition independent review units. The defaults
are `ARW_CONTEXT_SPLIT_MAX_DEPTH=3` and `ARW_CONTEXT_SPLIT_MAX_CHILDREN=8`.
A frozen split plan records initial cuts. Further rejected units use
`context-recovery.json` in the revision. Resume re-derives assignments from
frozen inputs. Each pair of leaves needs a technical seam, so eight leaves
can add 28 seam jobs. Set a run call budget before enabling this on large PRs.
Streaming rebuttals and cross-revision carry-over are disabled for split runs.
A partially accepted multi-role unit, a single indivisible hunk or an oversized
seam stays incomplete. Check `coverage-ledger.json` and Diagnostics / Calls.
For a validated obligation, the runtime accepted the packet assignment.
Check separate execution evidence before concluding that a test ran.

See [offline context experiments](context-lab.md) for the ten opt-in
settings, paired fixture measurements and their limits. In shadow mode,
Diagnostics / Calls distinguishes verified obligations from validated packets.

## Prompt and tool response formats

`ARW_CONTEXT_COMPACTION=compact` (default `off`) factors out shared graph
fields and sends only affected findings for isolated evidence repairs when
smaller. The runtime checks the patch against the full protected draft.
In Reviewer packets, this setting also shares repeated Java target lists.
Each link retains its source, kind and confidence. ARW uses the original
edges unless expansion matches the entire ordered list byte for byte and
the new text including instructions is smaller.
Receipts expose `evidence_format` with byte counts and mapping diagnostics.
See [Evidence repair diagnostics](evidence-repair.md) for the before/after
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

## JSON recovery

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

## Rebuttal calibration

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

[Documentation index](README.md)
