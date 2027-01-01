# Review a committed repository

Use this workflow to review existing behavior at one local Git commit. It
works without a PR, ticket, merge base, build or configured remote. It leaves
the checkout unchanged. For pending edits, see [Local review](review.md#review-local-changes).

| Goal | Start here | Model use |
| --- | --- | --- |
| Inspect a commit and estimate the work | [Preview](#preview-first) | Zero calls |
| Review the selected files or resume pending work | [Start and continue](#start-and-continue) | Eligible source goes to the provider |
| Inspect findings, missing evidence and usage | [Read the result](#read-the-result) | Reads saved files |

## Preview first

In the inbox open **Tickets, repositories & tools → Repository reviews**,
select a [mapped checkout](setup.md#map-the-repository-before-your-first-pr)
and enter a local branch, tag or commit. The default is `HEAD`. **Preview scope**
starts a local job with zero model calls. Inspect the full file inventory,
withheld files, instruction warnings and call estimate. Update any exclusions
and preview again before selecting **Start repository review**.

For the CLI, run from ARW. Replace `../shop` with the root of the target
Git checkout. A local path needs no repository mapping.

For [restricted payment reviews](payment-data.md), set `ARW_PAYMENT_DATA=restricted`
in the shell before both preview and execution. The CLI preview skips `.env`.
Changing the mode can change which source ranges are eligible.

```bash
node src/cli/arw.js review --all-source --local ../shop --dry-run
node src/cli/arw.js review --all-source --local ../shop --dry-run --json
```

Expect `PLANNED` with the commit SHA, file counts, initial call estimate and
scope digest. Check the SHA before reading the counts. The text preview
lists exclusions, gaps and warnings. The JSON preview includes
all file entries and their states. Protected names can be hidden. It includes
no file contents. Treat even the file names
as private. A CLI preview loads no executor and creates no run. The dashboard
keeps its preview metadata separately in `runs/repository-previews/`.
In restricted mode, also inspect each file’s `withheld` ranges in JSON.
An eligible file can still have lines withheld from review.

- Use `--repo owner/name` instead of `--local <root>` for a mapped checkout.
  Only local Git objects are read. Fetch any intended revision separately.
- `--head <ref>` picks one commit. Working edits, the index and untracked files
  are outside the snapshot. Git submodules and symlinks are never followed.
- Repeat `--exclude path` for exact paths or directory subtrees relative to
  the Git root. Use forward slashes and match case. An unmatched path stops
  the command so a spelling mistake cannot widen the scope.
- `minimum_calls` counts the initial review units required for full coverage.
  Each unit with findings needs a separate assessment. Repairs and transport
  retries may add calls. The preview gives no price or duration guarantee.

If the CLI refuses a preview, check the Git root, locally available ref and
exclusion spelling. Choose exactly one of `--local` and `--repo`. Save worker,
budget and continuation flags for the live command.

## Choose how to cite source

Choose **Source evidence** before previewing in the dashboard. On the CLI
include `--repository-evidence <mode>` in the scope arguments for preview,
start and continuation. The mode binds the execution and leaves the file
partition and scope digest unchanged. A change of mode requires a new run.

| Mode | What the host accepts |
| --- | --- |
| `literal` (default) | The exact line number and full text in the assigned range. |
| `quote` (experimental) | The same contract. If the supplied line number falls inside the range, ARW can correct only that number when the full nonblank quote occurs exactly once in the same range. Spaces matter. |
| `id` (experimental) | Each primary line has a reference specific to the run and job. ARW resolves the selected range and reference back to the original line number and text, then checks the normal packet contract. Adding references increases the prompt size. |

Adjacent context is never a citation. A valid coordinate does not establish
that a line supports a claim. The independent assessment still checks that
connection. A missing answer or `cannot_determine` remains a gap. The
report records `evidence_mode`. With `quote`, `usage.relocated` counts line
corrections across attempts, including rejected ones. `accepted_relocated`
counts the subset in accepted packets. Individual changes and diagnostic
codes are in the private receipts.

## Start and continue

**Leaving out `--dry-run` starts model work.** Use a provider authorized for
the entire selected scope. Read [Data handling](#data-handling) before starting.
The following PowerShell example passes the digest
from the inspected preview back to ARW. Adapt the checkout and remove the
`vendor/` exclusion if it does not exist.

```powershell
$scope = @('--all-source', '--local', '../shop', '--head', 'HEAD', '--exclude', 'vendor/')
$plan = node src/cli/arw.js review @scope --dry-run --json | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $plan.status -ne 'PLANNED' -or !$plan.scope_digest) {
    throw 'Preview failed. Check the scope and try again.'
}
$plan | Format-List sha, minimum_calls, scope_digest
$plan.files | Format-Table path, state, reason, warnings, withheld
$plan.coverage
```

Compare `minimum_calls` with your budget. If the preview lists 15 units,
a 12-call cap cannot finish them in one invocation. Even a smaller plan
can need more calls for assessments or retries. After checking the files
and budget, start the run from the same PowerShell window.

```powershell
node src/cli/arw.js review @scope --expected-scope $plan.scope_digest --workers 2 --max-calls 12
```

The dashboard binds each start to the preview automatically. On the CLI,
`--expected-scope` is optional. It matches the local root, ref, commit,
exclusions and partition plan. A changed scope stops before dispatch.
If the scope changed, preview again and inspect the new plan before retrying.
A moving ref invalidates work in flight. For reproducible runs use the
same full commit SHA in both commands.

`--workers` accepts 1–8. `--max-calls` is a positive per-invocation limit
shared across review, assessment and retries. Omitting it adds no call cap.
Existing `ARW_MAX_CALLS` and `ARW_MAX_INPUT_TOKENS` apply across the run.
The input budget uses estimates before dispatch and recorded usage afterwards.

For pending jobs, choose **Continue remaining work** or supply the review ID
printed by the CLI. Reuse the same scope and execution configuration.

```powershell
$reviewId = Read-Host 'Review ID'
node src/cli/arw.js review @scope --continue-from $reviewId --max-calls 12
```

A continuation validates saved packets, accepted quotes, receipts and the
runtime binding, then schedules the remaining work. A finished review with a
pending assessment retains its finding. An identifiable claim from a rejected
packet must survive correction and is counted separately until validated.
A completed `cannot_determine` row records missing context. Repeating a
completed job cannot supply a missing contract. Start a new scope when the
evidence changes. A hard interruption may leave incomplete artifacts.
Never edit receipts or delete a lock to force a run through validation.

## Read the result

Open the entry under **Repository reviews** or inspect
`runs/repositories/<review-id>/report.md`. The matching `report.json` includes
the coverage ledger, line checks, findings, assessments, gaps and token usage.
`manifest.json` records the frozen scope and configuration. Private job inputs
and receipts live under `review/revisions/`. CLI `--json` emits a compact summary
and the path of the local report.

| Status | Meaning |
| --- | --- |
| `EXECUTED_PASS` | Every eligible range has an accepted review row, every finding has a resolved assessment and there are no known coverage gaps. Supported findings can still exist. |
| `INCONCLUSIVE` | Missing context, withheld input, unresolved assessment or empty scope. Inspect the gaps. |
| `BUDGET_EXCEEDED` | A further call was needed after a budget stopped dispatch. Completed work remains visible. |
| `ENVIRONMENT_BLOCKED` | A provider or worker restriction stopped execution. Inspect the private receipts. |
| `EXECUTED_FAIL` | A required result failed to validate after the allowed attempts. |
| `INVALIDATED` | The frozen inputs or accepted artifacts changed. Start a new review. |

CLI exit codes are 0 for a successful preview or completed run, 1 for an
incomplete or failed report, and 2 for a refused request or runtime error.
Check findings even when the command returns 0. A supporting assessment is
a second model judgment. A disputed finding stays visible. Humans decide
what to fix. This mode cannot approve, publish or change a PR.

When usage is incomplete, recorded tokens are a lower bound. A completed
turn reporting zero tokens is distinct from a missing completion. Check
`usage.by_status` for calls with complete, partial, absent usage or no
completed turn. `not_dispatched` counts required jobs without a receipt,
including assessments known to be needed. A continuation includes prior
receipts in its totals. Never add the first report to its continuation.

The dashboard can reconstruct historical usage from verified receipt
prefixes. If those receipts are unavailable or changed it shows uncertainty.
Historical files stay unchanged. After a runtime or schema update, earlier
frozen contexts require a fresh review to use the new contract.

## What coverage measures

ARW inventories Git entries by object ID, checks blob identity and partitions
eligible UTF-8 text without extension or language requirements. That includes
tests, configuration, generated text and documentation unless excluded.
Binary data, empty files, known agent instruction files and manual exclusions
are listed separately. Protected content and paths, submodules, symlinks,
LFS pointers, unsupported encodings and oversize inputs are explicit gaps.
The limits include 16 MiB per blob, 32 KiB per JSON-encoded line and 4 KiB
per encoded path.

Each primary range has at most 480 lines and 32 KiB of encoded line data.
Units group up to eight ranges within a 64 KiB source allocation. Prompts
also contain instructions, a schema and, at split boundaries, up to 24 lines
and 4 KiB of context on each side. These windows earn no coverage credit.
Exact unambiguous implementation/test name pairs share a unit when they fit.
Name matching cannot establish which code a test actually exercises.

Each range needs a concrete note and exact source evidence, or a reason it
could not be assessed. Findings require a trigger, impact, correction and
matching full-line quotes. An independent job checks the claims against the
same evidence. The runtime checks coverage and quotes. It cannot prove a
model read every line carefully, verify distant dependencies or establish
runtime behavior. This first version runs no tests or builds, applies no
ticket-specific acceptance checks, and offers no API-specific or specialized
security assessment.

## Data handling

- The built-in executor uses Codex with the configured review model, assessment
  model and effort. Copilot is unsupported. Disable `CODEX_USE_USER_CONFIG`
  for ordinary repository reviews. Restricted payment jobs ignore user
  profiles. `ARW_EXECUTOR_MODULE` is a trusted test override with host privileges.
- Workers get scoped text in a fresh session and an empty working directory.
  ARW requests read-only permissions, disables the shell, web, image access
  and user project instructions, and attaches no MCP server. Some CLI builds
  expose helper tools. ARW stops on unexpected reported worker items. A
  reported event may arrive after an action has begun.
- Filtering is best effort. Review scope before sending proprietary code.
  Use an approved provider, restricted host account, isolation and network
  controls appropriate to your data. An empty directory and read-only mode
  alone cannot guarantee confidentiality.
- Keep prompts, events, raw replies, path lists and reports private. Limit
  access to the run directory and apply your organization's retention policy.
  A completed review provides no guarantee that all defects were found.
