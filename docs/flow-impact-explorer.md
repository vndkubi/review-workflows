# Flow, Impact and Code Explorer

Use **Flow** to trace a route between methods. Use **Impact** to find callers
whose behavior may depend on a change. Use **Explorer** to search a frozen
review or any indexed method at a particular commit, including code outside
the diff.

Suppose an endpoint calls either `fee(n)` or `negative(n)`. Both branches
share an entry point. Joining them into one chain would invent a call from
`fee` to `negative`. Read the separate `paths` in graph v4. The older `chain`
field contains one representative path.

## Pick the right source

| Question | Source | How to open it |
| --- | --- | --- |
| What could the reviewer see? | Frozen PR graph | In Flow or Impact, choose **Explore frozen PR**. Older snapshots need a refreshed v4 context. |
| Who calls a method outside the diff? | Repository at SHA | Use **Search entire commit** from a mapped PR or select **Repository at SHA** and supply a full local commit ID. |
| What changed between two commits? | Two indexes for one repository | Index both commits. Enter the later SHA in the main field and the earlier SHA under **Compare revisions**. |

Start the dashboard with `npm start`. In **Explorer**, choose **Index SHA**
to queue an index job or **Search** for a cached commit. Indexing uses local
Git objects without a model call. A repository search can reveal more code
than the original review included.

Search by class, signature or file. Select **Source** to check pinned lines,
**Flow** for both directions or **Impact** for callers. To connect two methods,
choose **Set path start**, find the destination and choose **Path from …**.
A shortest path is relative to the graph searched. Comparison matches Java
facts by file and signature, so a move may appear as a deletion and addition.

## Query from PowerShell

Replace the repository and path with a [mapped checkout](setup.md).
Check the result table before choosing an ID, especially for overloads.

```powershell
$repo = 'owner/name'
$sha = git -C C:\src\name rev-parse HEAD
$base = git -C C:\src\name rev-parse HEAD^
node src/cli/arw.js explore index --repo $repo --sha $sha
$hits = node src/cli/arw.js explore symbol --repo $repo --sha $sha --query 'PriceRule#fee' --json | ConvertFrom-Json
$hits.nodes | Format-Table id,symbol,path,line
$id = $hits.nodes[0].id
node src/cli/arw.js explore flow --repo $repo --sha $sha --symbol $id --direction both --depth 5
node src/cli/arw.js explore impact --repo $repo --sha $sha --symbol $id
node src/cli/arw.js explore source --repo $repo --sha $sha --symbol $id
node src/cli/arw.js explore index --repo $repo --sha $base
node src/cli/arw.js explore diff --repo $repo --base $base --head $sha
node src/cli/arw.js explore symbol --repo $repo --pr 42 --query fee
```

Use IDs from one graph for `path --from ID --to ID`. Other queries include
`callers`, `callees`, `tests`, `data`, `effects` and `gaps`. Only `symbol`
supports paging with `--offset`. Use `--resolution RESOLVED` or
`--resolution CANDIDATE` to narrow results.

## Read the graph

The [query engine](../src/lib/graph/query.js) traverses nodes and edges from
a [frozen snapshot or repository index](../src/lib/graph/explorer.js).
`graph_v4` includes paths, evidence locations and scope. `graph_v3` is a
compatibility view. The read-only [MCP server](../src/lib/mcp-graph-server.js)
restricts workers to the graph in their review manifest. A worker cannot
redirect a query to a different checkout.

- `RESOLVED` identifies a static javac target. `CANDIDATE` includes plausible
  interface implementations, structural matches, events and pattern-based
  sinks. Runtime execution remains `UNKNOWN`.
- `DATA_DEPENDENT` means a caller uses the result in an expression, assignment
  or return. Check the remaining route to the sink.
- `RETURN_UNUSED` leaves writes, exceptions and emitted events in scope.
- `BOUNDARY_EXCLUDED` covers simple integer comparisons on direct parameters
  with an immediately preceding early return. Inspect more complex guards manually.
- `CALL_ONLY` retains a call when stronger dependence evidence is unavailable.

## Diagnose missing paths

Check `coverage.gaps` for analysis omissions and `cuts` for query limits.
An empty result alone cannot rule out an affected caller.

| Stage | Cost or limit | Where to look next |
| --- | --- | --- |
| Flow | Defaults of 25 seeds, 300 visits, five upstream and three downstream hops | Inspect unvisited branches and `SEED_LIMIT`, `VISIT_LIMIT`, `DEPTH_LIMIT` or `FORWARD_LIMIT`. |
| Impact | Three caller levels by default, with selected resolved paths expanded in Flow | Check `AMBIGUOUS_DISPATCH`, `CALLER_SCOPE_LIMIT` and `UNRESOLVED_BINDING`. |
| Repository index | Supported source files up to 1 MiB each, plus `ARW_JAVA_AST_MAX_FILES` for javac | Inspect `runs/cache/program-graph`. Reindex after changing the JDK or restoring the checkout. |
| Query | Loads the JSON graph. A traversal can visit O(V + E) nodes and edges per direction. Default result size is 50 nodes with up to 300 edges. | Narrow the search or change the starting node after `RESULT_LIMIT`. Monorepo p95 and p99 remain unmeasured. |

Standalone indexing uses temporary snapshots and an empty javac classpath
when available. Structural analysis can fill gaps when javac is unavailable.
See [Java analysis](java-ast-analysis.md) for review settings and limitations.

## Interpret a bounded search

A path query returns FOUND, NOT_FOUND_IN_SCOPE or INCOMPLETE_SEARCH.
The search checks direct edges before limiting presentation. A depth or
visit cut leaves unexplored work. Matching routes respect direction,
resolution, depth and returned edges. Other known paths list omitted route
IDs and reasons. Reset filters to investigate them. Oversized MCP responses
return typed records and a next_cursor when more records remain. Repeat
the same query with that cursor. A single oversized record is marked omitted.

See [finding evidence and behavioral impact](behavioral-impact.md).

## Check a stored graph offline

```powershell
node scripts/test.js test/flow-v4.test.js test/explorer.test.js test/web-flow-graph.test.js
node scripts/flow-impact-benchmark.js audit <run-dir>
node scripts/flow-impact-benchmark.js compare <run-dir> <case-dir>
```

`audit` counts adjacent pairs from older chains missing in Impact. Expanded
search can explain some differences. `compare` and `replay` rebuild Flow from
stored Impact and the cited files at the old SHA. This checks consistency in
a limited scope. Measuring path precision, impact recall or reviewer accuracy
requires independent labels.

[Documentation index](../README.md#documentation)
