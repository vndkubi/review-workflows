# Trace a requirement through a review

Start with one acceptance criterion (AC). Find the exact words that define
the expected behavior, then follow the criterion to a review item, a unit
of work and a changed path. A file and a requirement may share a unit
without the file implementing that requirement.

## Read a specification

A criterion can carry several risk dimensions. ARW derives `risk_dimensions`
from checked quotes and retains `risk` for older readers. For example,
“refund the invoice” raises a question about rounding. It does not specify
whether to round each line or the total. An unrelated answer elsewhere in
the ticket leaves that question open.

Inspect `dimensions` in `spec.json` before approving the SPEC.

| Value | Interpretation |
| --- | --- |
| `ABSENT` | The text contains no recognized reference to the dimension. |
| `MENTIONED` | A phrase suggests a question worth checking. |
| `SPECIFIED` | A pattern matched a concrete rule. Verify the interpretation against the source. |
| `CONFLICT` | Rules in the table contradict each other. |
| `UNKNOWN` | There is too little evidence to classify the dimension. |

Patterns can miss unfamiliar phrasing, especially across languages. A
specified rule says nothing about whether the implementation follows it.
In strict mode, unresolved money and security questions prevent automatic
SPEC approval.

## Inspect a handoff

Follow the ticket from its source quotes through the SPEC or lightweight
path to analysis. Read `handoff.md` beside `implementation-handoff.json`.
The handoff includes digests of the requirements, SPEC, analysis and
oracle, plus the source revision when the checkout was clean.

`READY_FOR_PLANNING` allows a consumer to plan work. It grants no
permission to implement it. Proposed tests have not run. Supply trusted
inputs and the current SPEC decision separately to `consumeHandoff`.
A missing checkout or missing evidence remains a gap.

## Check a rule against observations

ARW can extract candidate rules about bounds, uniqueness, ownership,
state changes, idempotence, rollback, conservation and consistency. Each
candidate in `oracle.invariants` points back to a criterion and a quote.

For `refund <= paid`, supply both amounts as safe integers in the same
unit. Each entry in `observations` needs the candidate `id` and values
for `base` and `head`. The enclosing file must identify the base
`source_revision`, the full head SHA and the matching `oracle_digest`.

```bash
node scripts/invariant-compare.js implementation-handoff.json observations.json
```

Missing or unsafe numbers return `UNKNOWN`. The script compares supplied
observations. It runs no application tests and authenticates no signatures.
Treat `UNVERIFIED` as a lead.

## Choose the scope of assurance

| `ARW_ASSURANCE` | Effect |
| --- | --- |
| `off` | Skip the extra traceability analysis. |
| `shadow` (default) | Write diagnostics to `validation.json` without scheduling additional model jobs. |
| `review` | Give reviewers and advisors extra instructions and include a summary in `report.md`. |

Read `validation.assurance` for links in both directions, unanswered
checks, structural hotspots and available graph evidence. Keep inferred
intent separate from approved requirements on PRs without a SPEC.

In review mode, new specifications can add three-way combinations for
risk rules with at least three constrained variables. The other variables
use a combination that already matched. The limits are 128 extra rows
and 10,000 attempts per feature. An incomplete table blocks automatic
SPEC approval. Pairwise and mandatory cases still apply.

With `ARW_ASSURANCE_ESCALATE=on` in review mode, a multi-agent review
can request one additional vote for an eligible unit with an unresolved
SC, BZ, TX or CC check and no previous vote. Both `ARW_MAX_CALLS` and
`ARW_MAX_INPUT_TOKENS` must be positive. Repairs and retries consume
the same budgets. An empty vote leaves the original question open.

## Reproduce an offline assessment

Run from the repository root. Replace paths and IDs with your own inputs.

```text
node scripts/requirement-benchmark.js
node scripts/requirement-benchmark.js --manifest
node scripts/assurance-matrix.js high 1
node scripts/assurance-usage.js <run-dir>
node scripts/assurance-compare.js <before-id> <after-id>
node scripts/advisor-benchmark.js <blind-scores.json>
node scripts/assessment-evidence.js <scope.json> <evidence.json>
```

The original fixture study compared exact risk sets and specified gaps.
Developers saw both groups. The results measure fixture behavior only.

| Fixture check | Before | After |
| --- | ---: | ---: |
| Risk set, development | 17/30 | 30/30 |
| Risk set, held group | 13/20 | 20/20 |
| Preserved gaps, development | 14/23 | 23/23 |
| Preserved gaps, held group | 10/14 | 14/14 |

Baseline `e593934` used tool digest `16699a864c8e860d4d02d8e46b70427369bf9b7851ed829168061156ed69a92f`.
Both used fixture digest `84916b3ca407a552b3d1f1555a906433eed5432852d0068c82476d67146f426d`.

### Compare cost

- Ticket limits (`ARW_TICKET_MAX_CALLS` and `ARW_TICKET_MAX_INPUT_TOKENS`)
  span the stages sharing `work/receipts.json`, including retries and
  reruns. Zero disables the limit. Use one writer per ticket.
- Standard PR limits use `ARW_MAX_CALLS` and `ARW_MAX_INPUT_TOKENS`.
  Tool and provider overhead can exceed prompt estimates. Reviewer mode
  has [separate session limits](reviewer-implementation.md#start-a-session).
- `arw eval matrix` checks positive `--budget-input-tokens` and
  `--budget-output-tokens` between cases in one invocation. A running
  case can overshoot. For a blocked A/B plan, give `--file` the two
  `cells` for one block with `--case` and track the budget across invocations.
- Cached tokens are already in input. Worker time can overlap. Keep
  missing usage as `null`. Compare the same tool, corpus, model, effort,
  executor and repeats. Inspect quota failures and exit code 2 before
  interpreting a comparison. `PAIRED` means the inputs matched.

### Score advisor proposals

Supply unique blind IDs, non-overlapping `input_tokens` and `output_tokens`
and scores from 0 to 2 for correctness, preservation, simplicity, fit and
verifiability. A zero in correctness or preservation disqualifies a proposal.
The study threshold is 8/10. Count rejected proposals in the cost and
report fewer than 20 examples as an insufficient sample.

### Import external assessment evidence

The script accepts local records for a `generic` or `web` profile, scoped
to a full Git revision. Pass an empty array to obtain the `scope_digest`
and control list. Supply references only. Keep report contents and secrets
outside the input.

Each record needs `id`, `scope_digest`, `revision`, `control`, `kind`,
`result`, `tool`, `version`, `report`, `owner` and `configuration_digest`.
Kinds are `static`, `test`, `assessment` and `retest`. The last two need
`authorization`. A retest also needs `remediation`. Results are
`reported_pass`, `reported_fail`, `unavailable`, `failed` or `not_run`.

A reported pass contributes at most `PARTIAL`. A different revision or
scope cannot close a current gap. Review the external report independently.

Before enabling more checks, compare PR-only and approved-SPEC workloads
separately. Keep shadow mode while significant findings lack independent
labels, usage is incomplete or the change has only been tested on one repository.

[Documentation index](README.md)
