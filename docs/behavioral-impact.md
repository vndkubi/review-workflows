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
| ARW_BEHAVIOR_READERS | inherit | Q1, up to five readers per changed Java field. R1 exact storage with control dependency, R2 exact storage, R3 indirect or field only, R4 lexical candidate only. |
| ARW_BEHAVIOR_COMPARE | inherit | Q2, sample guard inputs and compare indexed states. Requires readers. |
| ARW_BEHAVIOR_NEGATIVE_PATHS | inherit | Q5, check leading return or throw guards and repeated call targets. Requires compare. |
| ARW_BEHAVIOR_TRANSACTION | on | Collect transaction annotations, rollback hints and listener phases. |
| ARW_BEHAVIOR_ASYNC | on | Collect Reactor, Future and callback hints. |
| ARW_BEHAVIOR_CROSS_SERVICE | on | Compare supported HTTP and messaging declarations in pinned related repositories. |
| ARW_BEHAVIOR_MAX_SERVICE_HOPS | 2 | Limit transitions across configured repositories, from 1 through 5. |

Shadow output lives in the revision's `behavior.json`. It does not add worker
jobs or supply the new behavior results to the worker. Changing settings can
require a fresh context. Keep the reviewed checkout and related commits
available for source inspection.

### Java diagnostics

Readers, comparisons and negative paths follow `ARW_BEHAVIORAL_IMPACT`.
With no configuration, all three run in `shadow` on Java reviews. Inspect
the results in **Diagnostics → Behavior**. Setting the parent to `off` skips
analysis. Setting it to `review` makes all inherited stages eligible to
supply worker references, including on installations already using that mode.

To disable only negative paths while keeping the other two stages in shadow,
set the following override with the default parent mode.

```dotenv
ARW_BEHAVIOR_NEGATIVE_PATHS=off
```

Choose `inherit` in Settings or remove the override to follow the parent
again. Explicit `off`, `shadow` and `review` values are preserved. The stages
run in order. A disabled prerequisite blocks downstream stages. A shadow
prerequisite limits its dependents to shadow. The existing evidence links
policy and behavior character budget still apply. Reviewers must verify
code quotes separately.

Reader ranking prefers distinct files among uncertain matches. A lexical
match can refer to another object or even a comment. Compare rows refer to
the named guard, action prefix or indexed state. For example, weakening an
early return can make its guard false while allowing the next call. A string
literal token represents an interned literal only. A repeated call target can
have different arguments or receivers. Counterevidence applies only to the
sample or path shown. No diagnostic changes approval, severity or execution
status. Check the gaps and totals before interpreting an empty list.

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

## From a write to an observable outcome

A constructor can set `configurable=true`, an anonymous initializer can
replace it with `false`, and a later method can read it. The user sees
a difference only if that value changes what the application does. For
example, a disabled feature flag can hide the button in both revisions.
Keep the write, the possible reader and the outcome separate.

```mermaid
flowchart TB
  subgraph Interface
    PR[PR snapshots] --> Analysis
    CI[Signed bundle] --> Verify
    View[CLI, report, Workspace and Explorer]
  end
  subgraph Analysis
    Diff[Java diff] --> Reach[Reaching writes and aliases]
    Reach --> Paths[Data and control paths]
    Paths --> Pair[Paired inputs and counterfactual]
  end
  subgraph Storage
    Pair --> Frozen[Bound behavior.json]
    Verify --> Observations[Append-only observation records]
    Frozen --> View
    Observations --> View
  end
  subgraph Reliability
    Limits[Path limits and gaps] --> Paths
    Trust[Host trust store] --> Verify
  end
```

Use **Code & Impact → Impact → Behavioral impact**, **Finding workspace**
or **Code Explorer → Behavior** with a frozen PR. Workspace matches
the finding's code ranges against changed writes. A match is contextual.
It does not endorse the finding. Expand a field to see the assumed state,
readers, forward or reversed steps, inputs, counter-evidence and gaps.
A repository-only SHA has no paired review context. Select a frozen PR
for this view. Older reviews can lack these artifacts.

```bash
node src/cli/arw.js behavior show --repo owner/name --pr 42 --json
node src/cli/arw.js behavior trace --repo owner/name --pr 42 --change CHANGE_ID
node src/cli/arw.js behavior observables --repo owner/name --pr 42
node src/cli/arw.js behavior gaps --repo owner/name --pr 42
node src/cli/arw.js behavior import --repo owner/name --pr 42 --bundle result.json
node src/cli/arw.js behavior verify --repo owner/name --pr 42
```

### What the labels establish

| Assessment | Evidence and limits |
| --- | --- |
| UNKNOWN | Missing, ambiguous or unsupported model. Inspect the reason. |
| POTENTIAL_IMPACT | A candidate dependency reaches a boundary. Storage identity, ordering or feasibility may remain open. |
| STATIC_DIFFERENCE | A modeled no-argument entry produces different output. |
| CONDITIONAL_IMPACT | A specific input witnesses different modeled outcomes. |
| MASKED_ON_PATH | One modeled path produces equal outcomes. Other inputs may differ. |
| EXCLUDED_IN_SCOPE | Equal output on the complete supported domain of the selected entry. Other entries, environments or external effects remain open. |
| OBSERVED_DIFFERENCE / OBSERVED_EQUAL | An accepted issuer reports stable, comparable runs of a single scenario. Attribution stays open. |
| CONFLICTING_EVIDENCE | Unstable repeats, conflicting comparable bundles or disagreement with a matching static scenario. |
| ENVIRONMENT_BLOCKED / UNVERIFIED_IMPORT | Incomplete execution or failed verification. Neither establishes an outcome. |

The interpreter follows public static entries and freshly allocated objects
in a closed Java subset. It follows constructor delegation, instance
initialization, local aliases, branches, supported calls, boolean inputs and
selected 32-bit integer operations. Integer samples cannot prove exhaustive
equality. For a static difference the engine replays head with the earlier
field value or skips the added write. If that fails to restore the modeled
base output, attribution remains unresolved. This check cannot isolate every
interaction between simultaneous edits. For an anonymous initializer,
the displayed last explicit write is a candidate under the listed assumptions.

A public return or throw provides a possible boundary. Database, event,
HTTP, response, scheduling, presentation, visibility, action and configuration
adapters provide additional candidates. A database call does not prove commit.
A send does not prove delivery. A view method does not prove a visible frame.
Test-only paths are labeled separately. Loops, recursive calls, unknown
dispatch, external state, static initialization, complex exception handling
and incomplete classpaths can prevent a comparison. No reviewed code runs.

| Setting | Default | Use |
| --- | --- | --- |
| ARW_BEHAVIOR_OBSERVABLES | on | Produce v2 state assessments. |
| ARW_BEHAVIOR_EFFECTIVE_STATE | on | Compute reaching writes and paired outcomes. |
| ARW_BEHAVIOR_EXPAND | off | Search pinned trees for additional Java readers and compile up to 32 additional files with up to 16 supporting owner files per side. |
| ARW_BEHAVIOR_PATH_PAIRS | 64 | Maximum input pairs per entry. |
| ARW_BEHAVIOR_PREDICATE_ATOMS | 32 | Predicate evaluations per modeled path. |
| ARW_BEHAVIOR_MAX_DEFINITIONS | 32 | Maximum definitions per storage location. |
| ARW_BEHAVIOR_CONTEXT_CHARS | 6000 | Separate character budget for assessment references when review mode is enabled. |
| ARW_BEHAVIOR_TRUST_STORE | unset | Absolute host path to trusted public keys. |

The default shadow mode keeps assessments outside model prompts.
Set `ARW_BEHAVIORAL_IMPACT=review` before a fresh review for bounded
references. Existing evidence-link rules still apply. Explicit observed
status labels in finding claims need linked verified references. This
check does not interpret arbitrary natural language. Imports do not
rewrite a frozen context. A new opt-in plan can carry verified references
from the preceding context at the same revisions and matching IDs.
Recheck current trust with `behavior verify`. A frozen historical prompt
cannot reflect a later revocation. Regenerate the report with `arw validate`
to include current imports. Human approval rules remain unchanged.

For a custom boundary put an array such as the following in the private
project policy file `config/projects/owner/name/observable-adapters.json`.
Only a matching compiler signature activates it. Policy edits change the
frozen digest. See [adapter kinds](../src/lib/behavior/adapters.js).

```json
[{"target":"demo.Screen#display(boolean)","kind":"UI_VISIBILITY"}]
```

### Signed execution evidence

Provision the trust store outside the reviewed checkout. Keep signing keys
on the issuer. A public key record has this shape.

```json
[{
  "issuer":"ci", "key_id":"team", "repositories":["owner/name"],
  "not_before":"2026-01-01T00:00:00Z", "expires_at":"2027-01-01T00:00:00Z",
  "revoked":false, "public_key":"-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----"
}]
```

Use [the executable bundle example](../test/behavior-execution.test.js)
and [the verifier](../src/lib/behavior/execution.js) as the wire contract.
The envelope holds `manifest`, a base64 Ed25519 `signature` over the
canonical UTF-8 manifest, and ordered `artifacts` with `id` and `content`.
Canonicalization sorts object keys recursively and preserves array order.
Only strings, booleans, objects and arrays are accepted.

- Manifest version `1.0` binds issuer, key ID, UTC issuance time, repository,
  context digest, both commit SHAs, assessment ID, observable ID, scenario ID,
  the four shared digests, observations and artifact descriptors.
- Each side has 3–100 runs with unique run IDs. Every run repeats the
  input, scenario, environment and runner SHA-256 digests. It also carries a
  completion boolean and the digest of the normalized outcome. The issuer
  defines normalization and is responsible for actual execution and isolation.
- For static conflict matching use the primary observable and hash the
  UTF-8 output of `JSON.stringify({entry,observable_id})` and
  `JSON.stringify(inputs)` for scenario and input respectively.
- Local bundle limit is 20 MiB, canonical manifest limit 2 MiB, at most
  100 text or JSON artifacts. Each descriptor binds ID, type and SHA-256 of
  UTF-8 content. ARW retains signed metadata and hashes, discarding payloads.
  Reverification checks stored metadata and current key trust. Original
  artifact bytes stay with the issuer. Invalid imports retain a hash and
  rejection code only. No payload enters a prompt.

### Reproducible offline checks

```bash
node scripts/behavior-benchmark.js observable-fixtures
node scripts/behavior-benchmark.js observable-corpus --baseline /isolated/A --candidate /isolated/B --output evals/paired --split development --repeat 2
node scripts/behavior-benchmark.js observable-compare --input evals/paired
node scripts/behavior-benchmark.js observable-report --input evals/paired
```

Use trusted isolated ARW roots with the identical `scripts/semantic-corpus.js`
driver, a shared absolute `ARW_EVAL_DIR` and a pinned `ARW_JAVA_HOME`.
The driver checkpoints each case and refuses changed inputs on resume.
A uses the prior runtime, B the candidate with expansion off and C the
same candidate with expansion on. Order is A/B/C/C/B/A. The report pools
both rounds for medians and maxima, and counts cases and assessments once.
Node RSS excludes the compiler JVM. The local regression limits are +25%
median time and +30% median Node RSS for B, +60% median time and +50%
median behavior artifact bytes for C, relative to A. They are experiment
thresholds, not service guarantees.

Only the checked-in fixture templates execute. They exercise 100 scenarios
in nine groups with two boolean inputs and three repetitions per revision.
The 70/30 split shares templates. The recorder stands in for external
systems. A passing fixture suite cannot establish accuracy on real PRs.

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
