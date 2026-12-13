# From a finding to its evidence

Use **Finding workspace** on a completed review, or **Investigate finding**
inside a finding card. Filter by severity, authority, verification, confidence
or assessment. Choose a citation to see the corresponding line range in both
revisions. The panes use the same line numbers. Insertions and renames can
shift the relevant base lines. The suggested change below them comes from the
review packet. A missing checkout leaves the saved quote visible.

Choose **Explore impact** on a matching method and follow its callers. Dashed
edges indicate candidates. The list preserves edge provenance. **Back to
finding** returns to the filter and citation selection. Keep the context ID in
the bookmark. A newer review can invalidate that link.

## Evidence lifecycle

```mermaid
flowchart LR
  A[Pinned inputs] --> B[Program graph and static facts]
  B --> C[Frozen evidence graph]
  C --> D[Unit references]
  D --> E[Worker packet]
  E --> F[Quote and link validation]
  C --> F
  F --> G[Review evidence graph]
  G --> H[Workspace and report]
  I[Developer assessment] --> H
```

Before a worker runs, the planner freezes an evidence graph with source,
symbol, semantic change, requirement, path and gap references. A unit gets a
bounded selection. A reference ID is meaningful only for its frozen revision.
The worker can look up facts through read-only MCP tools. It receives no
access to later verdicts or human feedback through this graph.

Each new finding supplies `evidence_links`. Its `sources` use zero-based
indices into the same finding's evidence array. At least one must identify
verified code. The validator checks quote ranges, repository, revision,
assigned graph IDs and overlap with cited lines. It rejects dangling links
and contradictory use of the same ID. Matching locations establish provenance.
A person still needs to assess the claim.

| Status | Interpretation |
| --- | --- |
| LINKED | The finding references supporting static evidence. |
| PARTIAL | A relevant relation remains uncertain. Inspect limitations. |
| UNAVAILABLE | A source-backed finding lacks the required graph context. |
| NOT_APPLICABLE | A local issue makes no graph claim. |
| Legacy evidence | The stored packet predates the contract or has no links. |

Validated links, source references, limitations and rebuttal references are
stored in `review-evidence-graph.json` under the review revision. Validation
binds the graph digest. Historical packets stay unchanged. Refresh older
contexts before attempting to resume with the new runtime.

## Inspect a completed review

```bash
node src/cli/arw.js evidence show --repo owner/name --pr 123
node src/cli/arw.js evidence trace --repo owner/name --pr 123 --finding T1-technical-F1
node src/cli/arw.js evidence gaps --repo owner/name --pr 123
```

The local API exposes `GET /api/prs/:id/evidence` and
`GET /api/prs/:id/findings/:findingId/evidence` or `/trace`. Supply
`context` to reject stale views. Collections return at most 100 items per
page with a total. Increase `offset` to inspect the rest. The worker tools
`arw_evidence_get`, `arw_evidence_neighbors`, `arw_evidence_path` and
`arw_evidence_gaps` read the frozen graph only. For a path, use a CALL_PATH ID.

## Behavioral analysis

Open **Code & Impact → Impact**. Start with the change and inspect the
caller chain, the dependency kinds, the guard and any remaining gaps. A
method can discard a return value and still depend on writes or exceptions.
The analyzer propagates potential effects through uniquely bound method calls.
A caller may inherit a possible effect that does not occur on every path.
A guard exclusion applies only to the modeled boundary.

| Setting | Default | Purpose |
| --- | --- | --- |
| ARW_EVIDENCE_LINKS | required | Use optional during transition or off to omit the new prompt contract. |
| ARW_EVIDENCE_CONTEXT_CHARS | 6000 | Maximum characters for extra unit references. |
| ARW_BEHAVIORAL_IMPACT | shadow | off skips analysis, shadow writes a separate diagnostic, review makes candidates available for unit selection. |
| ARW_BEHAVIOR_TRANSACTION | on | Collect transaction annotations, rollback hints and listener phases. |
| ARW_BEHAVIOR_ASYNC | on | Collect Reactor, Future and callback hints. |
| ARW_BEHAVIOR_CROSS_SERVICE | on | Compare supported HTTP and messaging declarations in pinned related repositories. |
| ARW_BEHAVIOR_MAX_SERVICE_HOPS | 2 | Limit transitions across configured repositories, from 1 through 5. |

Shadow output lives in the revision's `behavior.json`. It does not add worker
jobs or supply the new behavior results to the worker. Changing settings can
require a fresh context. Keep the reviewed checkout and related commits
available for source inspection.

### Limits to check before acting

- Integer partitions model comparisons with literal bounds. Other predicates
  may have only a constant witness or remain unknown. Unsupported expressions,
  aliases, loops and dynamic dispatch can hide relevant paths.
- Transaction annotations and nearby statements are static hints. Check proxy
  interception, the transaction manager, rollback rules and exception handling.
- Scheduling and completion APIs provide candidates. Confirm shared object
  identity, subscription, scheduler and failure propagation separately.
- HTTP and messaging matching is lexical. Source scanning includes changed
  Java files in the reviewed project and supported Java files in mapped
  repositories at their pinned commits. Dynamic destinations, multiline
  declarations, comments, unrelated same-name clients and deployment mapping
  can cause misses or false matches. A repository hop is not a proven call
  chain through the service. No broker, application or build is started.

## Java object state

The compiler indexes field initializers, static blocks, instance blocks,
anonymous initializers, constructors and ordinary methods as separate
contexts. In the Explorer, select the initializer to inspect its facts.
In **Code & Impact → Impact**, open **Behavioral impact** to see the
receiver, field, operation, before and after expressions, and possible reads.
A linked semantic change in the Finding workspace carries its source
coordinates and, when available, the setter's assignment.

A state record describes a source edit. For example, a new assignment of
`false` yields `STATE_ADDED` even if the previous runtime value is unknown.
Two allocations of the same class can have different receiver keys.
A field assignment can also generate a mutation fact for downstream callers.
Do not count these two perspectives as separate defects.

| Signal | Interpretation |
| --- | --- |
| `STATE_CHANGED` | An aligned write has a different operation or structural expression. |
| `STATE_REMOVED` | A base write has no corresponding head write. |
| `STATE_REORDERED` | The same writes to one storage location occur in a different order. |
| `EXACT` | The static storage key matches. Repeated executions may access different instances. |
| `FIELD_ONLY` | The field matches but object identity remains uncertain. |

The analyzer follows local aliases and one direct setter with a single
parameter-to-field assignment, a known target and an available body.
A private or final target, a final class or a directly allocated concrete
local can establish dispatch. Conditional setters, ambiguous receivers,
multiple unmapped initializer blocks and missing dependencies leave gaps.
A `?` field is an unresolved candidate. Source hashes for string constants
support equality checks without including string contents in the IR.

The diff aligns writes by mapped file, context, receiver and field.
It compares equal sequences first, then uses a bounded longest common
subsequence table for edits. A group above 65,536 comparison cells leaves
a `STATE_ALIGNMENT_LIMIT` gap when alignment would be necessary.
Renames depend on Git rename detection. Reads may precede the write,
occur under a different guard or never run. The engine does not execute
constructors or establish final values, transaction order or runtime reachability.

## Comparing compiler revisions offline

For a paired experiment, use the same benchmark scripts and environment with
each engine. Set `ARW_EVAL_DIR` to the absolute Java study directory when
running from isolated source snapshots. Pin `ARW_JAVA_HOME` to the same
JDK. Run the first command on the baseline and the second on the candidate.

```bash
node scripts/behavior-benchmark.js corpus --split development --output baseline.json
node scripts/behavior-benchmark.js corpus --split development --output candidate.json
node scripts/behavior-benchmark.js compare-results --baseline baseline.json --candidate candidate.json --output comparison.json
```

With `--output`, corpus mode measures the semantic engine directly.
It materializes pinned source blobs, selects all changed Java files and
adds supporting types up to 128 total files per pair. Changed files always
take precedence. Nearby anonymous allocations and their supertypes are
prioritized before other names. Maven archetype templates are excluded
from support selection. The same paths are used where present in each tree.
Each case uses a fresh Node process. Peak RSS excludes the compiler JVM.
Total time includes source selection, javac, comparison and shadow analysis.
There is no application build, full review, repository-wide caller search or
model execution. Without `--output`, the original evidence-pack benchmark
below still runs.

A matching output file resumes completed cases and retries blocked cases.
Different inputs require a new output file. The comparison rejects mismatched
case sets, revisions, scope hashes or configuration. It separates new and
removed sites from changed metadata at a unique common site. Inspect those
pairs manually. Any blocked case suppresses aggregate performance metrics.
Keep results outside Git under the ignored evaluation directory.

## Offline checks and promotion

```bash
node scripts/flow-impact-benchmark.js correctness
node scripts/evidence-benchmark.js fixtures
node scripts/behavior-benchmark.js fixtures
node scripts/behavior-benchmark.js smoke
node scripts/behavior-benchmark.js corpus --split development
node scripts/behavior-benchmark.js compare --baseline off --candidate shadow --repeat 2
```

Corpus runs require verified local Java cases. Use `--case <id>` to isolate one case.
Each case uses a temporary local clone at the recorded head SHA. Provision
space for its working files and the analysis cache. Missing semantic data
produces a nonzero exit status even when the remaining diagnostics succeed. The comparison shares one
evidence pack per case and alternates analysis order. It reports incremental
time, graph size, artifact bytes, gaps and cumulative Node peak RSS.
It excludes model calls, related repositories and end-to-end latency.
Inspect initial and repeated runs separately.

Keep shadow enabled until a budgeted experiment on identical inputs measures
recall, independently adjudicated precision, lost serious findings, token use
and wall time. Test the evidence contract separately from behavioral context.
Follow the [evaluation guide](evaluation.md) and preserve unresolved cases.

[Architecture](architecture.md) · [Documentation index](../README.md#documentation)
