# Java semantic analysis

Use semantic analysis to ask what changed inside a method and which review
unit needs that information. ARW reads Java syntax using the JDK compiler
and records selected facts about symbols, values, effects and control flow.
The diff compares facts from two revisions. The reviewer still has to
establish whether a user can observe the change.

## Defaults and overrides

The [feature resolver](../src/lib/java-capabilities.js) computes defaults from
the enabled stages. Clear conflicting overrides when disabling a parent stage.

| Setting | Default | Effect |
| --- | --- | --- |
| `ARW_JAVA_AST` | `on` | Use javac when available |
| `ARW_JAVA_CAPABILITIES` | `on` | Collect enriched Java facts |
| `ARW_JAVA_SEMANTIC_GRAPH` | `on` | Link evidence across the analyzed scope |
| `ARW_JAVA_BUSINESS_CHECKS` | `on` | Assign relevant checks to review units |
| `ARW_JAVA_ANALYSIS_LEVEL` | `diff` | Compare the pinned base and head |
| `ARW_JAVA_SEMANTIC_CONTEXT` | `on` with checks and `diff` | Include relevant evidence in unit prompts |
| `ARW_FULL_FLOW` | `auto` | Let the runtime select flow analysis |

Set `ARW_JAVA_SEMANTIC_CONTEXT=off` to inspect collected facts in
`static.json` under `java_evidence.semantic` without sending the extra semantic
context to reviewers. To restore the original javac index, set
`ARW_JAVA_CAPABILITIES=off` and remove dependent overrides. Selecting `legacy`
alone can leave business checks enabled.

## Choose an analysis depth

| Cumulative level | What becomes available |
| --- | --- |
| `legacy` | Original index and existing checks |
| `symbols` | Owners, signatures, receivers, small integer and boolean constants |
| `aliases` | Allocations, local aliases, reads, writes and mutations |
| `effects` | Parameter effects, exceptions, returns, callbacks and known APIs |
| `flow` | Argument binding, callers, returns and simple reference forwarding |
| `control` | Within-method control edges, branches and selected early exits |
| `diff` | Differences between pinned revisions |

For example, isolate local alias analysis in the current PowerShell session.

```powershell
$env:ARW_JAVA_CAPABILITIES = 'on'
$env:ARW_JAVA_ANALYSIS_LEVEL = 'aliases'
$env:ARW_JAVA_SEMANTIC_CONTEXT = 'off'
```

For non-default enriched levels, explicitly enable semantic context if needed.
It depends on the graph and business checks. Regenerate frozen contexts after
a tool digest change. The cache key accounts for runtime version, JDK, file
scope and level. Enriched analysis bypasses caching with an external classpath
because its dependencies can change in place. An unreadable cache is rebuilt.

## Interpret a result

```text
Git base and head -> javac -> facts and edges -> facts relevant to the change
                                             -> unit prompt -> validation -> report
```

`RESOLVED` identifies a static target. `CANDIDATE` marks a plausible link,
`AMBIGUOUS` means more than one interpretation remains and `UNRESOLVED` means
there is insufficient information. Keep `execution=UNKNOWN` for static facts.

- **Aliases and effects.** Local aliases, direct parameter returns and mutation
  through uniquely matched signatures cover a subset of heap behavior.
  Reflection, generic dispatch and nested lambdas can obscure other paths.
- **Control flow.** Conservative branch joins and incomplete exceptional exits
  make the control-flow graph approximate. A later source line cannot establish
  happens-before ordering or prove that a guard dominates every path.
- **Comparison.** Matching uses files, Git renames and signatures. Facts are
  compared by kind and occurrence. An insertion can shift several matches.
  String contents are omitted from the intermediate representation, so a
  string-only change may produce an empty diff.
- **Missing inputs.** Inspect gaps for missing base commits, dirty inputs,
  parse failures and incompatible JDKs before interpreting an empty result.

## Reproduce the offline benchmark

Use Node and a JDK 11+ that understands both revisions. Set `ARW_JAVA_HOME`
when necessary. The benchmark extracts changed Java blobs into temporary
snapshots, which may lack the build metadata needed to select a JDK.
It does not fetch dependencies, build the application or call a model.

```powershell
node scripts/java-ast-benchmark.js fixtures
node scripts/java-ast-benchmark.js corpus --split development --levels legacy,symbols,aliases,effects,flow,control,diff
node scripts/java-ast-benchmark.js compare --baseline legacy --candidate diff --warm --repeat 2
```

Start with fixtures. Corpus and comparison runs need verified cases
(`java_eval.verified=true`) under `<ARW_EVAL_DIR>/corpus/cases`, a local
checkout and full commit IDs with base ancestral to head. The default root is
`evals/java-study`. Keep the JSON and Markdown reports in `ast-benchmarks/`,
private labels and source snapshots out of Git.

`--warm` uses a temporary Git index and checks graph equality. Timing includes
compiler and graph work, with both revisions processed sequentially for diff.
Repeats reverse the configuration order on even iterations. Report p95 only
with at least 20 valid observations per level. Record background load. Node
peak RSS is cumulative and javac peak memory is unmeasured (`null`).

`overlap_only` checks label locations. It cannot establish reachability or
review recall. Gap counts deduplicate messages, so they can be lower than the
number of unresolved calls. A legacy zero may mean the fact was never extracted.

## Decide whether to spend a Luna budget

1. Pass fixtures and the offline suite, including negatives and missing dependencies.
2. Inspect a development case for a useful new evidence path or a corrected binding.
3. With a budget, pair identical inputs and tool digests, changing one setting.
   Keep `gpt-6-luna`, max effort and worker count fixed. Proposed stop conditions
   include over 15% more input, over 20% higher wall p95 with sufficient samples,
   a lost serious defect or lower precision.
4. Adjudicate independently. Use clean controls, repeats and a holdout from
   another repository before claiming an improvement. Historical
   [Java pilots](java-execution-review.md) used pinned settings and cannot
   establish the effect of today's defaults.

[Documentation index](../README.md#documentation)
