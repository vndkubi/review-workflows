# agent-review-workflows

ARW reviews GitHub pull requests and local Git changes against source code,
tickets and team rules. It produces a Markdown report with findings, cited
lines and gaps in coverage. You can inspect the same evidence in a local dashboard.

A model proposes findings. The Node.js runtime checks their evidence against a
pinned revision. You decide which findings to submit.

[Kiểm chứng nghiệp vụ, handoff và đo chi phí offline](docs/assurance.md)

## Quickstart

For a first review, stage a change in an existing Git repository. Replace
`../payment-api` with that checkout's path. Run these commands from ARW with
Node.js 20+, Git and a signed-in Codex CLI. There are no npm dependencies.
See [installation](docs/setup.md) for a new machine or a custom provider.

```bash
node src/cli/arw.js setup --check
node src/cli/arw.js setup --preset fast
node src/cli/arw.js review --local ../payment-api --mode staged
node src/cli/arw.js ui
```

The check is offline. Setup writes local configuration. The fast preset uses one
reviewer and a 20-call limit. Review sends context to your configured model.
Open the printed `report.md` or visit the dashboard at `http://127.0.0.1:8787`.
Untracked files are outside the staged snapshot.

For a PR, sign in with `gh auth login`, [map the local clone](docs/setup.md#map-the-repository-before-your-first-pr)
and run `node src/cli/arw.js review --repo your-org/payment-api --pr 123`.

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
Other missing fields are requested by path when unambiguous. Other failures use
the existing full repair budget. Review obligations, evidence validation and
human gates stay in force. Two consecutive placeholder responses without
evidence or tool activity stop a job as `INCONCLUSIVE`. Two such jobs stop
additional packet dispatch for that model and effort within the batch.

Inspect `receipts.json` for schema and completion modes, filled fields,
repair reasons and repair output bytes. Drafts and diagnostics stay under
each attempt directory. An explicit `ARW_PACKET_COMPLETION=legacy` still
requests full rewrites. Remove that override to use the default.
Changes to the runtime or execution settings require a fresh frozen context.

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

Run `npm test` for the offline suite or `node src/cli/arw.js --help` for available
commands. `npm run doctor` makes a live model call. Keep the dashboard on loopback
and keep `runs/` private. Reports and prompts can contain source code and ticket text.

## System Knowledge Bank

Open **Knowledge** in the local dashboard or run `node src/cli/arw.js kb list`.
Register sources and sync a pinned snapshot before selecting a flow for manual AI analysis.
Reviews default to `ARW_SKB_MODE=off`. See the [System Knowledge Bank guide](docs/system-knowledge-bank.md)
for version selection, optional shadow and review modes, coverage gaps and budgets.
