# How ARW reviews a change

The standard review pipeline turns a Git change and optional requirements
into a report a person can challenge. A **unit** is an assignment, such as
checking a changed rule and its callers. A **job** runs a role on that unit.
A **packet** is the structured response that passes validation. A job may
need several attempts to produce one packet.

[Trace a review](#follow-a-review-through-the-code) · [Check the stored evidence](#run-layout) · [Diagnose a result](#investigate-an-unexpected-report) · [Compare other workflows](workflow-architecture.md)

## System map

```mermaid
flowchart TD
  subgraph UI["1. Interface and ingestion"]
    Web["Loopback dashboard"] --> Jobs["Job queue"] --> CLI["CLI"]
    T["File, Jira or Confluence"]
    G["GitHub PR or local Git snapshot"]
  end
  subgraph Logic["2. Orchestration and review"]
    Spec["Ticket pipeline"] --> Gate["Formal SPEC decision"]
    Gate --> R["PR orchestration"]
    Spec -->|Lightweight items| R
    R --> E["Static evidence and planning"]
    E --> F["Freeze inputs and plan"]
    F --> D["Driver and model jobs"]
    D --> V["Validate evidence and coverage"]
    V --> Report["Report"]
  end
  subgraph Data["3. State and evidence"]
    F --> C["Revision context"]
    C --> V
    D --> P["Attempts, packets and receipts"]
    P --> V
    Report --> Run["Local run directory"]
  end
  subgraph Infra["4. Host tools and reliability"]
    Git["Pinned Git objects"] --> E
    Java["javac or structural index"] --> E
    D --> Exec["Isolated executor configuration"]
    Exec --> D
    C --> Check["Drift checks"]
    Check --> D
  end
  CLI --> R
  CLI --> Spec
  T --> Spec
  G --> R
  Report -->|Reviewer mode| Session["Reviewer session receipt"]
  Session --> Decision["Local REVIEW decision"]
  Session --> Analysis["Compare sessions and record feedback"]
  Report -->|Standard PR| Preview["Local draft preview"]
  Preview -->|Explicit publish| Draft["Pending GitHub review"]
  Draft --> Human["Human submission"]
```

Read the arrows as dependencies and user choices. Several steps share one
Node.js process. The standard PR route can start from a diff alone. A
lightweight extraction can supply unapproved items, while a formal SPEC
has its own decision. Confirming intent can pause a review. A provider call,
a local REVIEW decision and sending a draft each have separate effects.

| Layer | Contract | Where to check it |
| --- | --- | --- |
| Interface and ingestion | CLI options and dashboard jobs select a workflow, repository and input. | [Command dispatch](../src/cli/arw.js), [web server](../src/web/server.js) |
| Orchestration | The runtime assigns required checks and accepts or rejects worker responses. | [PR orchestration](../src/lib/pr-review.js), [driver](../src/lib/driver.js) |
| State | A run identifies the task. A context binds one version of its sources, plan and configuration. | [Run and gate records](../src/lib/runs.js), [context storage](../src/lib/freeze.js) |
| Reliability | Git, local tools and the selected executor provide evidence under explicit limits. | [Git operations](../src/lib/git.js), [executor selection](../src/lib/executor.js), [worker environment](../src/lib/worker-env.js) |

## Follow a review through the code

| Stage | Input and operation | Output to inspect |
| --- | --- | --- |
| Intake | [CLI](../src/cli/arw.js) dispatches the command. The [dashboard](../src/web/server.js) queues long jobs. [Local review](../src/lib/local-review.js) snapshots tracked changes. | Repository identity, base and head commits |
| Intent | [Ticket pipeline](../src/lib/ticket-pipeline.js) collects source material. [Spec logic](../src/lib/spec.js) checks declared classes and rules for gaps and contradictions. | Ticket evidence, spec, review items, gate state |
| Scope | [PR orchestrator](../src/lib/pr-review.js) selects the mode and gathers [static evidence](../src/lib/static-evidence.js). The [planner](../src/lib/plan.js) groups work into units. | Plan, assigned files, checks and caller obligations |
| Freeze | [Freeze logic](../src/lib/freeze.js) binds inputs, policy, tool digest and execution configuration to a revision. | Context ID, digest and input snapshots |
| Execution | [Driver](../src/lib/driver.js) schedules work, accounts for budget, handles retries and collects model output. | Attempt logs, accepted packets, receipts and optional rebuttals |
| Validation | [Validator](../src/lib/validate.js) checks evidence and assignments against frozen inputs. [Outcome logic](../src/lib/outcome.js) computes the recommendation. | Packet errors, unresolved obligations and blocking findings |
| Reporting | The driver finalizes execution status. [Report renderer](../src/lib/report.js) checks [artifact bindings](../src/lib/artifacts.js) before writing. | Revision report and latest copy |
| Delivery | [Publisher](../src/lib/publish.js) checks the review context and prepares inline comments and a summary. | Dry run or pending GitHub review |

### What changes with the review mode?

- **Single agent** gives one reviewer the whole diff. This is the fast preset.
  It skips the model planner, seam reviews, red team and synthesis.
- **Free review** runs the configured free reviews and plain review without
  planned units. It can serve as an evaluation baseline.
- **Multi-agent** can divide the work by concern. W1 reviews units, W2 looks for
  failures between units, W3 challenges findings and W4 optionally synthesizes results. The default `ARW_SKIP_SYNTHESIS=on`
  leaves consolidation to the runtime.
  Small-change routing, streaming, settings and budget affect which jobs run.
  Check the plan and receipts before assuming a particular wave ran.

The dashboard queue and the worker pool control different things. A queued job
can use several workers. Increasing workers can shorten independent work while
raising concurrent demand on the provider. It cannot remove a dependency on a
completed plan or a pending human decision.

## Worked example: a fee threshold

Imagine a PR changes `total > 100` to `total >= 100` in `FeePolicy.fee`.
The ticket says “above 100”. This example illustrates the reasoning a
reviewer should check. It is not a measured result.

1. **Intent.** With integer totals, compare 99, 100 and 101. Only 100 changes.
   If the ticket instead says “large orders”, the threshold needs clarification.
2. **Static evidence.** The Java analyzer can surface a boundary change.
   Impact searches for callers. Flow may show `Checkout.submit → FeePolicy.fee`
   and `Quote.preview → FeePolicy.fee`. These are separate paths.
3. **Challenge.** Inspect the caller's guard. If it rejects totals of 100, that
   path cannot demonstrate this regression. Check whether a second caller
   passes 100 and uses the changed fee in a charge.
4. **Evidence.** Cite the comparison at the pinned head, the relevant caller
   and the requirement. A matching quote establishes what the source says.
   A production charge still depends on inputs and runtime dispatch.
5. **Decision.** Review the finding and rebuttal. If the caller lies beyond a
   traversal limit, report the remaining uncertainty and use
   [Explorer](flow-impact-explorer.md) to investigate that SHA.

### Trace the example in a saved run

Use this path to investigate why two people reached different conclusions
about the fee. The file names below are relative to a standard run.

1. In `run.json`, confirm the base and head. Compare the plan with the
   actual fee change. A local staged review uses a temporary snapshot
   commit, so the head can differ from the developer's branch tip.
2. Read `review/context.json`. Follow its `context_id` into
   `review/revisions/<context_id>/`. Check `inputs/review-items.txt`
   when present. Is the threshold an approved rule, an inference, or missing?
3. Find the assigned unit and role in `units.json`. Compare its caller
   obligations to `packets/<role>/<unit>.json`. If the packet is missing,
   inspect `jobs.json`, then use `attempt_dir` in the relevant receipt.
4. Compare the accepted quote and any rebuttal with `validation.json`.
   A valid packet can still report a failed business rule. The
   [scripted end-to-end test](../test/e2e.test.js) exercises a finding
   that covers both a failed rule and a boundary. It expects a completed
   review and a request for changes.
5. Read `report.md` for that revision. Use the [reviewer handbook](reviewer-handbook.md)
   to decide whether further evidence is needed before acting.

### Reproduce a boundary finding offline

The fee example above is illustrative. For a runnable case, use the
[scripted Java and Python fixture](../test/e2e.test.js). It runs against
temporary Git repositories and supplies model responses locally.

```bash
node scripts/test.js test/e2e.test.js test/carry-over.test.js
```

| Change in the fixture | Assertion to look for | What it establishes |
| --- | --- | --- |
| A member should get 10% off at 1,000,000 or more, but the method uses a strict greater-than test. | Unit `B1` fails `CK-BZ-1`. The report includes the P2 discount finding and the caller `CheckoutController.quote`. | A rule failure and an answered caller check can coexist. |
| A later commit edits only `billing/fees.py`. | A new context reruns first-pass units `B2` and `V0`, carries four packets and one rebuttal, and still requests changes. | Reuse is selective even when the set of changed files stays fixed. |
| The selected SPEC changes at the same head. | The [same-head test](../test/carry-over.test.js) changes the context ID when it switches tickets, edits wording, adds evidence or records approval. | Matching the code revision alone is insufficient for reuse. |

These assertions exercise the runtime with controlled replies. They cannot
measure how often a live model will discover the defect.

## Trust boundaries and recovery

| Boundary | Protection | What to do when it fails |
| --- | --- | --- |
| Checkout and ticket text | Treat supplied text as evidence. Worker configuration limits automatic loading of project instructions and personal skills. | Inspect the frozen input and the source of the claim. Keep credentials out of prompts. |
| Model output | [Pre-freeze jobs](../src/lib/loose-job.js) and frozen jobs use validation and repair. Code quotes are checked against Git or input snapshots. | Read the failed attempt and validation errors. A schema-valid answer can still be wrong. |
| Reproducibility | Frozen jobs check the context before and after a model subprocess. Changes to the tool, policy or inputs can invalidate it. | Stop using stale output. Rerun against the intended revision and regenerate the context as needed. Never patch stored evidence. |
| Coverage | Missing dependencies, query limits and exhausted budgets can leave gaps. | Inspect the recorded gap, restore the dependency or adjust scope, then repeat the relevant check. |
| Human decisions | [Gate records](../src/lib/runs.js) bind decisions to hashes. The optional clean-spec policy excludes PR-derived intent. | Revisit changed artifacts. No automatic policy approves REVIEW. |

The dashboard is intended for one local user. Keep it on loopback. Worker
configuration reduces unintended instruction loading. It does not isolate
arbitrary host commands. Review any locally configured tools before enabling them.

## Finding evidence

A model proposes a location and a claim. The [source reader](../src/lib/validate.js)
loads code from Git at the frozen base or head. A related repository needs
a resolvable pinned source. Other evidence can come from a frozen input
or a referenced artifact under the same revision. If a declared snapshot
is missing or edited, a run-level file cannot silently replace it.

[Quote validation](../test/validate-quote.test.js) can normalize whitespace
and correct a location when the source identifies the excerpt unambiguously.
A repeated quote without a usable location can fail. Even a matching line
leaves reachability, runtime effects and business intent open.

The [evidence lifecycle](behavioral-impact.md) separates the frozen graph available to workers from links produced after packet validation. Behavioral analysis defaults to a separate shadow artifact.

## Run layout

```text
runs/tickets/<KEY>/                   ticket evidence, requirements, SPEC and gates
runs/prs/<owner>__<repo>__<n>/
  run.json                            identity, phases, active review plan
  plan.json, pr-review-plan.md         planning data and readable plan
  plan-work/receipts.json             planning and preflight receipts
  report.md                           latest report copy
  published.json                      preview or pending review record
  gates/                              decisions bound to reviewed artifacts
  review/context.json                 active context ID and digest
  review/revisions/<context_id>/
    context.json                      full source, inputs, tool and execution manifest
    review.patch, units.json          saved diff and assignments
    inputs/<id>.txt                   frozen inputs, including policy snapshots
    jobs.json                         status by job
    receipts.json                     attempts grouped by output
    attempts/<attempt>/               diagnostics and private worker output
    packets/<role>/<unit>.json        accepted review responses
    rebuttals/<finding>.json          challenge results when applicable
    synthesis.json                    optional synthesis
    validation.json                   status, findings, gaps and packet hashes
    report.md                         report for this context
```

This is a representative layout. Optional files depend on the workflow and
completed stages. The top-level report is convenient for the latest run.
For an investigation, use the revision whose context ID matches validation.

### Reviewer sessions

The [session supervisor](../src/lib/reviewer-session.js) owns the attempt
under `runs/prs/<id>/reviewer/attempts/<attempt>/`. Start with `snapshot.json`
for Git identity, `ledger.json` for call history and `result.json` for the
outcome. Each attempt has its own review artifacts. The dashboard can also
read a [local comparison archive](review-analysis.md#compare-sessions-from-different-runs-directories).

The [feedback store](../src/web/reviewer-assessments.js) writes annotations
outside that attempt. It checks the report digest, finding hash and previous
feedback version before saving. The report and the decision remain separate
from these annotations.

## What can be reused?

The [orchestrator](../src/lib/pr-review.js) checks the existing context
unless `--refresh` was requested. The context digest covers more than a
commit. For example, a different approved SPEC can change how the same
head is graded.

| Situation | What happens | What to verify |
| --- | --- | --- |
| Same context and inputs | ARW can revalidate saved packets and schedule outstanding work. | A rerun may still perform provider preflight. Check new receipts. |
| Head, merge base, review mode or grading changes | The old context is stale. ARW prepares a new one. | Compare both context IDs and check whether any unit was carried over. |
| Eligible incremental review | [Carry-over](../src/lib/carry-over.js) examines compatible units, cited files and dependencies. Candidates must validate again. | Inspect the carry-over phase. A matching filename alone is insufficient. |
| Explicit `--refresh` | Bypasses the normal context reuse check. | Expect new planning and review work. Check the budget first. |
| Evidence changes during execution | Drift can abort dispatch or invalidate results. | Retain failed attempts and restore a consistent source before rerunning. |

A Reviewer continuation uses [separate authorization](../src/lib/reviewer-continuation.js).
A [repository continuation](repository-review.md#start-and-continue) uses
the saved repository scope. A standard run directory cannot stand in for
either of them.

## Investigate an unexpected report

1. Inspect `run.json` for the selected repository, revision and stage status.
2. Compare the plan with the relevant file and caller. If the file was outside
   scope, establish why before tuning the model.
3. Find the unit's packet, then inspect its attempts and receipts for invalid
   evidence, budget stops or executor errors.
4. Compare the packet with rebuttals, validation and the final report. A
   withdrawn candidate and a missing job require different remedies.

For a standard PR, `node src/cli/arw.js validate --repo your-org/shop --pr 123`
rechecks stored work without a model. It can rewrite validation and the
report, so preserve the version under investigation first. The driver reads
the assigned jobs again and checks packet dependencies. A previous pass
without its packet cannot supply coverage.

The driver marks detected drift `INVALIDATED`. Otherwise a complete
outcome with valid or absent synthesis yields `EXECUTED_PASS`. Incomplete
work or an invalid supplied synthesis yields `EXECUTED_FAIL`.
`EXECUTED_PASS` describes execution. A review can complete and still identify
serious defects. Treat `INCONCLUSIVE` and `ENVIRONMENT_BLOCKED` as unresolved.
For stored evaluation runs, follow the [diagnostic guide](eval-diagnostics.md).

## Resource trade-offs

| Choice | Cost and limiting factor | When to fall back |
| --- | --- | --- |
| Compiler analysis of both revisions | Local CPU and memory grow with the selected sources. Missing dependencies limit attribution. | Keep structural matches and report unresolved calls. |
| Wider traversal | More graph work, source reads and potentially larger prompts. | Surface omitted callers and inspect the highest-risk path manually. |
| More concurrent workers | Can reduce waiting for independent units. Provider limits, planning and dependencies still constrain throughput. | Lower concurrency if rate limits or retries dominate. |
| Retained worktrees and receipts | Easier diagnosis and replay at a disk and privacy cost. | [Preview retained excerpts](retain-evidence.md) before releasing a worktree. Check what you will lose. |

Compare equivalent runs using [timing and usage records](review-operations.md#which-jobs-used-the-tokens).
A missing usage field leaves cost uncertain. No p95 or p99 latency target
has been established here.

[Documentation index](README.md)
