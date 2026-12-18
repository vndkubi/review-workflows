# How ARW reviews a change

ARW is a Node.js application that coordinates Git, static analyzers and model
processes. The CLI and the local dashboard share the same review pipeline.
A review answers three separate questions. What was supposed to happen?
What changed in the code? Which claims survive an evidence check?

## System map

```mermaid
flowchart TD
  subgraph UI["1. Interface and ingestion"]
    Web["Loopback dashboard"] --> Jobs["Job queue"] --> CLI["CLI"]
    T["File, Jira or Confluence"]
    G["GitHub PR or local Git snapshot"]
  end
  subgraph Logic["2. Orchestration and review"]
    Spec["Ticket pipeline"] --> Gate["SPEC decision"]
    Gate --> R["PR orchestration"]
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
  Report --> Session["Reviewer session receipt"]
  Session --> Decision["Local REVIEW decision"]
  Session --> Analysis["Compare sessions and record feedback"]
  Report --> Preview["Standard PR only: publish preview"]
  Preview --> Draft["Pending GitHub review"]
  Draft --> Human["Human submission"]
```

The ticket path is optional. A gate records a decision about specific artifacts.
Reviewing unconfirmed intent leaves that uncertainty visible. The diagram shows
dependencies. Each box can be a function in the same process.

## Follow a review through the code

| Stage | Input and operation | Output to inspect |
| --- | --- | --- |
| Intake | [CLI](../src/cli/arw.js) dispatches the command. The [dashboard](../src/web/server.js) queues long jobs. [Local review](../src/lib/local-review.js) snapshots tracked changes. | Repository identity, base and head commits |
| Intent | [Ticket pipeline](../src/lib/ticket-pipeline.js) collects source material. [Spec logic](../src/lib/spec.js) checks declared classes and rules for gaps and contradictions. | Ticket evidence, spec, review items, gate state |
| Scope | [PR orchestrator](../src/lib/pr-review.js) selects the mode and gathers [static evidence](../src/lib/static-evidence.js). The [planner](../src/lib/plan.js) groups work into units. | Plan, assigned files, checks and caller obligations |
| Freeze | [Freeze logic](../src/lib/freeze.js) binds inputs, policy, tool digest and execution configuration to a revision. | Context ID, digest and input snapshots |
| Execution | [Driver](../src/lib/driver.js) schedules work, accounts for budget, handles retries and collects model output. | Attempt logs, accepted packets, receipts and optional rebuttals |
| Decision | [Validator](../src/lib/validate.js) checks claims against frozen sources. [Report renderer](../src/lib/report.js) presents findings and gaps. | Validation result and Markdown report |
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

The [evidence lifecycle](behavioral-impact.md) separates the frozen graph available to workers from links produced after packet validation. Behavioral analysis defaults to a separate shadow artifact.

## Run layout

```
runs/tickets/<KEY>/      ticket-evidence.md, requirements.{json,md}, analysis.{json,md}, gates/, work/
runs/prs/<owner>__<repo>__<n>/
  run.json               identity, phases, units (statuses written by the driver only)
  pr-review-plan.md, plan.json, report.md, published.json, gates/
  review/revisions/<context_id>/
    context.json         frozen source + input hashes (+ tool hash)
    inputs/*.txt         evidence pack, requirements, scenarios, policies, agent charters
    packets/<role>/<unit>.json, rebuttals/<finding>.json, synthesis.json
    receipts.json        one entry per model call: mode, tokens, time, errors
    attempts/<job>-<n>/  prompt.txt, events.jsonl, raw-candidate.txt
    validation.json      the model-free verdict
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

## Investigate an unexpected report

1. Inspect `run.json` for the selected repository, revision and stage status.
2. Compare the plan with the relevant file and caller. If the file was outside
   scope, establish why before tuning the model.
3. Find the unit's packet, then inspect its attempts and receipts for invalid
   evidence, budget stops or executor errors.
4. Compare the packet with rebuttals, validation and the final report. A
   withdrawn candidate and a missing job require different remedies.

`EXECUTED_PASS` describes execution. A review can complete and still identify
serious defects. Treat `INCONCLUSIVE` and `ENVIRONMENT_BLOCKED` as unresolved.
For stored evaluation runs, follow the [diagnostic guide](eval-diagnostics.md).

## Resource trade-offs

Compiler analysis uses local CPU and memory. Semantic diff can analyze both
revisions. A structural fallback preserves partial coverage with less certainty.
Broader traversal increases graph work and may increase prompt size. Review
receipts expose model usage and timing. Compare equivalent runs before setting
latency targets. This guide makes no p95 or p99 guarantee.

[Documentation index](README.md)
