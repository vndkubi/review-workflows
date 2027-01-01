# Trace a change to its callers

Start with a changed method. Check [how each caller matched](#structural-matches) and [which repositories were searched](#related-repositories-and-indirect-references). For a UI change, [follow a button](#which-buttons-might-reach-a-change). A static path still needs an input that can reach it.

## How caller evidence is collected

### Structural matches

The structural index drops comments and strings, then records declaration
ranges in Java and Python files. An added line at the head revision or a
removed line at the base can mark a declaration as changed. ARW looks for
callers up to three levels away and adds tests reached this way to test
impact as `call`.

| Match | Why it appears | What to check |
| --- | --- | --- |
| Resolved | The caller imports the type or module, shares its package or calls within the same class or file. | Check overloads and dispatch. |
| Name only | Another declaration could share the name. The search stops here and drops common names such as `get`. | Find the receiver and import. |
| Typed | A field, parameter, local or explicit construction names the changed type. | Inspect the declared type and value at the call. |
| Interface | The declared receiver is a supertype of the changed type. | Determine which implementation is injected. |

Receiver clues include `OrderService orders`, `var x = new T()`,
`svc = FeeService()`, `o: Other`, `new T().m()` and `T.m()`. A receiver
declared as an unrelated type, or a type-like `Other.name(...)` that
names a different owner, can rule out a match.

Check the directory counts before assuming there are no callers. Files
excluded by `ARW_IMPACT_MAX_FILES`, over 400 KB or unreadable are outside
the search. `ARW_IMPACT_MAX_EDGES` defaults to 40 sites per level. Zero
keeps all. Resolved non-test calls come first, then tests and name-only
matches. The report counts omitted sites and omitted resolved calls.

### Related repositories and indirect references

Beyond calls, the analysis lists references **by name**: configuration files naming the type
(`applicationContext.xml`, MyBatis mappers, YAML/properties, with the method id when present), reflection
(`getMethod("x")`, `getattr(o, "x")`), and **HTTP clients** of changed endpoints (Spring `@…Mapping`,
Flask/FastAPI decorators) found by path in non-handler files. Other repositories are searched when a
repository lists them under `"related"` in `config/repos.json` (configured names, absolute paths, or
`{ "repo": "acme/bff", "ref": "v1.4.0" }` to read the version your service is pinned to): callers that import
the changed type or module, and clients of changed endpoints, read-only at that ref (default: the checkout's
HEAD). The ref is resolved to a sha and frozen with the context. A resolvable caller there (import, typed
receiver or endpoint path) can become a caller check. A name alone cannot. The reviewer gets
its lines in the prompt and quotes them with `"repo": "<name>"`, checked against the frozen sha.

### Which buttons might reach a change?

Under **Code & Impact**, open **Flows** or **Impact** and expand a
button path. **Show button** opens the binding and **Show call** opens
the line that calls the changed function. Both read the reviewed revision.
Use these clues to decide which screen to try. A path does not prove that
the button is enabled, visible or used at runtime.

The dashboard looks for a named handler in the same file as a React
`<button onClick={submit}>`, Compose `Button(onClick = { submit() })`
or SwiftUI `Button("Buy") { submit() }`. It follows a direct caller
recorded in the frozen impact index. If the handler itself changed,
the dashboard can link straight to its declaration. For React
`<Button onClick={submit}>` this only shows where the prop is passed.
Check whether the component calls it. Caller and handler lookups share a limit of 12 files
of at most 150,000 characters each. The dashboard displays up to 30 paths. Indirect
callbacks, navigation, Vue templates and state updates may be missed.
An empty list leaves UI impact unknown. This display does not change
the review plan, findings, coverage or approval.

### Java compiler resolution

The host JDK runs `src/lib/JavaIndex.java` with annotation processing disabled.
The compiler can distinguish overloads, typed receivers and method references.
If attribution fails, inspect the structural matches and gaps. By default,
`ARW_JAVA_AST_SCOPE=auto` can narrow the input to relevant Java files when
the repository exceeds `ARW_JAVA_AST_MAX_FILES` (8,000 by default). A scoped
index cannot establish coverage of the whole repository. Set `ARW_JAVA_AST=off`
to use structural analysis.

[Java semantic analysis](java-ast-analysis.md) defaults to `diff` with
semantic context, capabilities, graph and business checks enabled. Flow stays
on `auto`. To omit semantic evidence from prompts, set
`ARW_JAVA_SEMANTIC_CONTEXT=off`. To return to the original javac index,
set `ARW_JAVA_CAPABILITIES=off` and clear explicit dependent overrides.
See [Flow, Impact and Code Explorer](flow-impact-explorer.md).

Install JDK 11 or later on the ARW host. Use a JDK at least as new as the
project's Java level, with `java` on PATH or `ARW_JAVA_HOME` set. No target
build is required. The live `arw doctor` diagnostic compares the configured
repositories' Maven or Gradle Java levels against the JDK. Check for parse
failures, newer language features and duplicate classes across modules.
The compiler may keep just one declaration, so ARW discards ambiguous
answers. Failed parses fall back to structural matching. To resolve library
calls, supply library JARs via `ARW_JAVA_CLASSPATH`.

Generated code, unconfigured repositories and some reflection remain
unknown. `ARW_IMPACT=off` skips impact analysis.

## Planning and optional analysis

### Static checks

Before planning, inspect `runs/prs/<id>/static.json` or the dashboard
overview. Look for GitHub check runs, commit statuses, failing annotations,
lint results on added lines and candidate tests for changed Java or Python
sources. A test name or a reference can suggest where to look. It cannot
establish that a test ran.

ARW scans added lines for possible secrets. Optional tools include Ruff,
Semgrep and PMD. Inspect missing-tool gaps. Semgrep uses the bundled
[baseline](../config/policies/semgrep/baseline.yml) or `ARW_SEMGREP_CONFIG`.
The checkout's configuration requires `ARW_SEMGREP_ALLOW_REPO_CONFIG=1`.
PMD uses `ARW_PMD_RULESETS`. Set `ARW_STATIC=off` to disable linters.

Only configure trusted `static_commands` in `config/repos.json`. A tool or
plugin may execute project code. The runner uses no shell, removes secrets
from the environment and prefixes file arguments with `./`. Use `{files}` to
place file arguments and report each result as `path:line: message`.

| Setting | Default | Effect |
| --- | --- | --- |
| `ARW_PLAIN_CONVERT_EFFORT` | `medium` | Effort for converting a plain review to JSON |
| `ARW_CACHE_WARM` | `off` | Optionally start one W1 job before dispatching others |
| `ARW_REBUTTAL_SEVERITY` | `P3` | Challenge eligible P1 through P3 clusters in W3 |
| `ARW_MAX_INLINE_COMMENTS` | `7` | Send overflow to the review body |

**Refactor suggestions (opt-in).** With `ARW_REFACTOR=on`, one more model job runs after everything the review
decides: a simplifier (`agents/simplifier.md`) proposes simpler code for the lines the PR added — reuse of an
existing helper, duplication, nested control flow, dead code, an indirection with a single use. Reviewers still
report defects only. This lane is separate and never reaches the recommendation, the gate or the red team. A
proposal is validated like any model output (quotes against the frozen head, replaced lines that are whole and
occur once), then the runtime drops, without a repair call, what replaces lines the PR did not add, lines an
open defect finding quotes, or a replacement that does not measure simpler (code lines, nesting depth, branch
count). Remaining suggestions are checked statically with `ARW_REFACTOR_LINT_GATE` (default `on`): any
suggestion that introduces a new linter/secret hit is marked `BROKEN`, and clean suggestions remain
`UNVERIFIED` (ARW never executes PR code). The report section "Refactor suggestions (not in the verdict)"
shows each suggestion with its numbers and label and counts what was dropped. Stored under
`revisions/<context>/refactor/`. `arw publish` lists non-broken suggestions in the review body (`BROKEN` ones
are not published). `arw feedback` reads back what the reviewer did with each suggestion apart from the
findings. A dropped suggestion is never remembered as a rejected finding. The dashboard shows them under the
findings and as a Refactor step.

**Large PRs.** The whole-diff viewpoints (V0 technical, V1 business) answer one coverage row per file, so on
more than `ARW_VIEWPOINT_FILES` (25) files they are split into parts of neighbouring files (`V0_1`, `V0_2`, …).
Every unit gets a deterministic risk score (changed lines, boundary signals, money/auth/data paths up,
docs/tests down) and units run riskiest first inside each wave, so a budget stop (`ARW_MAX_CALLS`,
`ARW_MAX_INPUT_TOKENS`) can leave work undone. Inspect the reported gaps. Above `ARW_LARGE_PR_FILES`
(60) files or `ARW_LARGE_PR_LINES` (2000) changed lines the report and the dashboard say the PR is too large to
review well and propose a split along the planned units (units sharing files stay together).

**Reviewing a new push.** When you run another standard review after the PR head moves, the previous plan is kept if the PR still
changes the same files, and a packet from the previous context is carried over when the tool, review items,
spec and policies are byte-identical, the unit is the same, none of its files changed on either side of the
diff, and no file it cites changed. Carried packets (and the rebuttals of their unchanged findings) are
validated against the new frozen sources like any model output. Whatever fails runs again. When enabled, synthesis
runs again. `--refresh` forces a full re-plan and re-review.

Useful flags: `--workers N`, `--single-role` (business units get only the business pass),
`--skip-seams`, `--skip-rebuttals`, `--skip-synthesis` (opt-outs are recorded in `validation.json`),
`--refresh` (re-plan and re-freeze). `arw validate` re-checks everything on disk with no model calls.

[Inspect a PR plan](pr-preparation.md#inspect-a-running-review) · [Review guide](review.md) · [Evidence limits](behavioral-impact.md)
