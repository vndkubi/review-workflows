# Review a local change or prepare a GitHub draft

This guide covers the standard review workflow. For one manually selected
PR with a local decision, use [Reviewer mode](reviewer-implementation.md).
That mode cannot publish to GitHub. Both workflows use a model.
For a check without one, see [Offline checks](offline-checks.md).

## Review local changes

For all committed source at a single revision, use [Repository review](repository-review.md).

Run one command from the ARW checkout. Replace `../payment-api` with the
path to your repository.

```bash
# Commits on the current branch since it diverged from main
node src/cli/arw.js review --local ../payment-api --base main --mode branch

# Changes in the index
node src/cli/arw.js review --local ../payment-api --mode staged

# Tracked changes, including edits outside the index
node src/cli/arw.js review --local ../payment-api --mode worktree
```

Staged and working-tree reviews create a temporary Git commit for a stable
snapshot. They leave your branch, index, stash and working files in place.
Untracked files are excluded. The report under `runs/prs/local__<dir name>__<n>/`
is refreshed when you repeat the review for that repository, branch and mode.

## Start with a ticket (optional)

Choose one source. The first example reads Jira. The second uses a local
file and a checkout.

```bash
node src/cli/arw.js ticket ACME-7 --repo your-org/payment-api
node src/cli/arw.js ticket ACME-7 --from-file ACME-7.md --repo-dir ../payment-api
```

In the dashboard, open **Tickets → New SPEC or ticket**. Paste plain text
or Markdown in **SPEC or ticket text** and select **Extract requirements**. This
standalone input needs no issue key. Open **Tickets** to read it later.

- **Requirements extracted** means the lightweight path saved one review
  item per criterion. Read **What should happen** first. Expand the source
  next to an interpretation to compare it with the original words. The
  default path produces `spec-lightweight.md` without an approval step.
- For decision tables, pass `--formal-spec` to the ticket command. Read
  **What the requirements say**, then compare the boundary examples if
  available. For example, a rule for refunds *above* $500 leaves exactly
  $500 open unless another rule covers it. Ask about **No rule** or
  **Conflicting rules** and verify any **Inferred** outcome before deciding.
  These are expectations. Check the PR review for code evidence.
- The original text, developer handoff, extraction details and run history
  are available separately when saved. An extraction can be newer than a
  formal spec. Check the sources shown with the decision.

For a formal spec, read `runs/tickets/ACME-7/spec.md` or the dashboard
and check the rules, open questions and review items. To approve it,
run `node src/cli/arw.js gate approve --ticket ACME-7 --gate SPEC`.
If the refund rule is missing, for example, you can reject it instead.

```bash
node src/cli/arw.js gate reject --ticket ACME-7 --gate SPEC --note "The refund rule is missing"
```

Repeat the ticket command to rebuild the specification after rejection
or continue analysis after approval.

## Review a GitHub PR

[Map the checkout](setup.md#map-the-repository-before-your-first-pr)
and replace the repository and PR number. To supply an approved ticket
explicitly, append `--ticket ACME-7`.

```bash
node src/cli/arw.js review --repo your-org/payment-api --pr 123
```

Read `runs/prs/your-org__payment-api__123/report.md`. If the command
stops at `AWAITING_INTENT`, inspect the ticket key printed in the log
and [check its specification](#how-arw-turns-a-ticket-into-checks).

## Read the requirements behind a PR review

In **Summary**, look for **Expected behavior**. Read the expectation,
the conditions and any reason it might fail. **Mixed answers** means the
recorded result combines different answers. For example, one reviewer
may find the setting stays on when saved, while another cannot tell
whether it survives an upgrade. **Inferred** means the expectation itself
needs checking. A match alone cannot settle either question.

Choose **Source and answers** to open that exact item in **Coverage → Items**.
If the review changed, check the latest Summary before relying on a
reused item ID. In a new `report.md`, the **Review brief** flags these
cases even on long reviews. Look up the ID in **Review items** for each
role's original note.

For the full view, open **Coverage → Spec**. Start with **What this review checked**. The
first group puts mismatches, unclear answers, ungraded items, assumptions
and mixed answers in reach. The totals count each item once. Open
**Source and review notes** for the original quote and each role's
assessment. **Original item and review ID** shows the exact saved wording.
**Coverage → Items** opens the same checks without the current ticket.

Use **Read by requirement** to see which items considered a particular
example. For instance, two rules may check the same response under
different conditions. Read both results, including any disagreement.
A requirement with no linked item still needs a separate check. The
links come from the review snapshot and do not show that a test ran.

On longer lists, search within the selection. The counts follow the
visible items. Choosing another requirement clears the search. Choose
**All review items** to return to the full list, including checks with
no linked requirement.

To check a particular answer, expand its **code references**. Choose a
file and line to read the surrounding code at the reviewed revision.
The shaded range shows the cited lines. When the saved quote covers
only part of that range, an underline locates the exact excerpt. Read
the rest of the cited lines too. If the same text appears more than
once, check each occurrence. A text match alone cannot confirm a claim.
References marked **(base)** show the earlier revision. When a reviewer
described the earlier behavior, look for **Before this change**.

To keep this code available offline, [preview the archive with
`--include-spec`](../README.md#keep-code-excerpts-after-a-pr-review) while
the PR worktree is still present. The default archive saves code cited by
findings. A matched expectation can have useful code and no finding.

A source match only tells you the quoted text occurs at that location.
Inspect the condition and the test assertions yourself. A quoted test
does not establish that it ran. **Saved quote** keeps the original text
available if the source cannot be opened. **Citations unavailable** means
the saved files could not be tied to these answers. This can happen with
older reviews. The recorded notes remain visible.

For example, a PR promises to leave an existing workflow unchanged.
If the reviewed files never show that workflow, check the existing test or
ask the author to demonstrate it. A review can have no blocking findings
and still leave that question open.

- **Matched** means the review recorded a match. Check the notes to learn
  whether anyone ran a test. **Mixed answers** means the individual
  verdicts differ, even when the aggregate is a match.
- **Unclear** means the review could not establish the answer.
  **Not graded** means no verdict was recorded. **Not applicable** means
  the check did not apply in the reviewed scope.
- **Inferred** marks an assumption. A rule's source label and the approval
  of a specification are separate. A match against an unconfirmed
  expectation is advisory.

A PR can use acceptance criteria without a full decision table. These
checks come from the saved review, even if the ticket has since changed.
If the original inputs cannot be verified, ARW identifies the missing
evidence and keeps the recorded results. **Read current ticket** takes
you to the version you can approve or reject when a formal SPEC exists.
A decision there does not change the earlier review. Run a new review
to evaluate the updated expectations.

### Check an expectation by hand

When writing a SPEC, expand **See a SPEC example** next to the text
box on **New SPEC or ticket** or **Paste SPEC** for a PR. You can select
the example without changing your input. Give each case its own bullet
under **Acceptance criteria**. Write Given, When and Then on one line.
Put unresolved questions under a separate heading. For example, a client
can successfully read a failed job's status. Describe what the user
should see in that case.

In **Coverage → Items**, open **Check by hand** under an item with linked
criteria. The same option is available on the ticket's SPEC. For a past
review, use the version in Coverage. A ticket can change after review.

Read the setup, action and observable result for each example separately.
A rule and its example can have different sources. **Inferred criterion**
means you should confirm that example, even if the rule is confirmed.
If a profile should omit a field, check whether the response actually
leaves it out. Returning the field with a null value is a different result.
An HTTP operation in the original text is a clue to what to check. Confirm
what the client should display or request next, including on failure.

Open **Gherkin draft** to read the same example in Given, When, Then
form. An asterisk keeps a condition that already reads like an action
or outcome. Clarify the setup first. Missing steps, placeholders and
multiline text stay in the manual view. A draft has no step definitions,
performs no requests and records no test result or approval.

### Plan one path through the examples

Expand **Plan a manual test** in **Coverage → Items** or on a SPEC.
Start with the result a user should see. Search for a setup, request,
outcome or criterion and choose **Add** in the order you want to try
the steps. You can add a step twice, move it up or down, or remove it.
Changing the search keeps your chosen steps. Leaving the view clears
them.

For example, choose the request, the waiting state and the failed
state in the report example. A status request may return HTTP 200 while
the export itself has failed. Check the error and whether Download
is hidden. Make a separate plan for the ready state. Before moving to
the next step, confirm how the client obtains the report ID and how
it should handle a lost response. An example number or shared field
does not establish the order of requests.

After adding steps, turn on **Client flow**. Each step shows its setup,
action and expected result. **Before step** shows the starting condition
of the next example in your order. Compare it with the current result.
If a report request only acknowledges receipt, where does the client get
the report ID for the next request? Stop if you cannot establish that
link. Moving, repeating or removing an example updates both the screen
and the test sheet. Turn the option off for the shorter sheet.

In your copy, record the status and response fields or the cached data
used, then what the client showed or did. Record what lets you continue,
such as the same report ID. A lost reply leaves the outcome unknown.
Check recovery on a separate path before assuming that another request
is safe. No request is sent by this view.

Use **Test sheet for QA → Select test sheet text** to select a draft
you can copy. Check the source and remove private data before sharing.
Record actual observations, evidence and cleanup in your own copy.
Planning runs no tests, calls no model and changes no decision.

The review uses its frozen requirements. The ticket uses its displayed
SPEC or saved lightweight criteria. Use the version in **Sources**
when comparing drafts. A criterion without a linked review item is
available for discussion even though no item verdict can be attributed
to it. Confirm inferred behavior and any missing setup with the owner.
If the sources cannot be matched, check the original requirements.

## Exit codes

These codes describe the standard workflow. [Reviewer sessions](reviewer-implementation.md#read-the-report) and [offline checks](offline-checks.md) have their own status codes.

| Code | Meaning |
|---|---|
| 0 | success, including `--help`, `-h`, `help` and running with no command |
| 1 | the command ran but did not pass, or the command is unknown (usage is on stderr) |
| 2 | drift or another uncaught CLI error (bad arguments, missing artifact, failed preflight) |
| 3 | `AWAITING_INTENT`: the derived PR intent must be confirmed at the SPEC gate, then the review is run again |

## How ARW turns a ticket into checks

A model only *declares* the spec: decision areas, input variables, value classes (ranges for numbers and dates,
values for enums, plus invalid and missing classes), rules with results, and verbatim quotes. Everything that
must be counted is done by `src/lib/spec.js`:

- the classes of a numeric or date variable must partition the whole line with no gap or overlap;
- **every** value combination is checked: none of the rules covers it → open question (gap); two rules give
  different results → contradiction. Gaps are compressed into patterns such as `member=*, total=negative`;
- boundary values are computed where crossing a class boundary changes the result (999,999 | 1,000,000);
- scenario rows list every combination up to 64. Above that they are pairwise, plus one row per rule and every
  business boundary, so business coverage is kept;
- a rule labelled CONFIRMED must quote the ticket verbatim, or it is downgraded to INFERRED;
- review items are generated from all this: one per rule, per business boundary, per gap and per contradiction.

A PR review is graded per review item. A business reviewer gives pass, fail, not_applicable or cannot_determine
for every item, and one finding can cover several failed items. Risky rule and boundary items must be decided
before the review counts as complete. Set `ARW_AUTO_APPROVE_SPEC=1` to let a deterministic policy approve
clean specs (no gaps, contradictions or inferred rules).

**Ticket evidence** is the ticket (Jira REST, an MCP server, or a file), the Confluence pages it links to or
that mention it, its **linked tickets and parent** in brief (summary, status, description; `ARW_LINKED_ISSUES`,
default 5; each is its own quotable evidence block), and **images**: Jira image attachments (REST, or MCP with a
mapped download tool), or screenshots you pass with `arw ticket KEY --from-file t.md --image screen.png`.
Images are stored with their sha256 under `runs/tickets/<KEY>/attachments/` and sent to the requirement,
audit, spec and analysis jobs with `codex --image`; a changed image re-runs the later stages and a tampered one
is not sent. Text that only an image shows cannot be quoted, so it becomes an INFERRED item a person confirms
at the SPEC gate.

The automatic SPEC policy excludes PR-derived intent. If you see
`AWAITING_INTENT`, inspect the generated ticket key in the log, decide at its
SPEC gate and rerun the same review. An unconfirmed specification can guide
investigation, but it cannot establish what the product owner approved.

## Read the result before publishing

1. Match the report's head SHA to the change you want to review.
2. Read the execution status and gaps. A completed run can still recommend changes.
3. For each serious finding, verify the trigger, the changed line and its effect on
   a caller. Read the rebuttal and any unresolved assumptions.
4. Inspect the dry run for inline placement and overflow. Publishing sends a
   pending review to GitHub. Open it there to edit and submit it yourself.

Preview the standard PR review locally.

```bash
node src/cli/arw.js publish --repo your-org/payment-api --pr 123 --dry-run
```

The preview writes `published.json` locally. To create a pending review
on GitHub, run the same command without `--dry-run`. Review and submit
the draft yourself on GitHub.

### Read security coverage

In a manually selected review, follow **Assigned security checks** in the reviewer
summary to see each unit, rule, verdict, next action and any visible findings that
cite that rule in the same unit. This section appears in both `shadow` and
`review` mode. Set `ARW_ASSURANCE=off` before freezing to omit it.

ARW counts each assigned `CK-SC-*` rule once per unit. Project policy owners can
classify a rule in `config/projects/<owner>/<name>/checklist.md` before freezing.

```markdown
- PRJ-ACCESS-1: Verify access to the requested account.
  - source: ADR-024
  - paths: src/**
  - security: true
```

Use `true` to include the rule or `false` to exclude it. Omit the field to leave
the rule unclassified. Duplicate fields and other values are invalid. The frozen
policy determines classification. The field does not select extra checks.

**COMPLETE** means the review completed and every assigned security check has
a conclusive answer. A failure or exemption counts as an answer. Inspect failures
and exemptions separately. **INCOMPLETE** indicates unfinished work or unresolved
answers. **NOT_ASSESSED** means no classified security check was assigned.
**UNAVAILABLE**, **STALE** and **INCONSISTENT** flag missing data, revision or
integrity problems, and conflicting or unmatched answers respectively.

Required coverage remains unknown. The independent assessment has its own status.
These counts cannot establish that a test ran or that a change is secure.
They do not approve a review or change the runtime recommendation.

## Dashboard and local access

```bash
npm start            # = node src/cli/arw.js ui  → http://127.0.0.1:8787/
```

If you updated ARW while the dashboard was running, save any drafts, restart
the dashboard and reload the tab. A server started before the update can return
404 for new scripts even when the updated page is visible.

Use **Theme** next to **Jobs** to choose **Light**, **Dark** or **System**.
**System** follows your device by default. Tabs at the same dashboard address
share the preference. The browser remembers it across reloads when local storage
is available.

The dashboard lists runs, starts reviews and ticket runs as queued jobs (one at a time) that run the same `arw`
commands and stream their logs. It shows findings with diffs, rebuttals and the cited source lines at the frozen
commit, lets you approve or reject the spec (a rejection note rebuilds it), record gate decisions, and preview
or create the pending GitHub review.
**Settings** in the sidebar edits the executor, review options
(written to `.env`, comments kept, applied to new jobs without a restart), the ticket source (an MCP server
with a connection test, or Jira/Confluence REST), and the repository list. Secrets are write-only: the page
only shows whether they are set, and MCP headers must reference them as `${NAME}`. Diagnostics runs
`doctor` with streamed output.

It binds to 127.0.0.1 only, rejects unexpected `Host`/`Origin` headers, requires a per-start token for every
write, and sends a strict CSP. There is no login, so do not expose it beyond your machine.

### Read a finding

The **Review inbox** groups each review by its next action. Switch **Show** to
**Most recent first** for a chronological list. Filters can overlap. **Run completed**
describes execution. A completed run can still recommend changes or leave work
unverified. Check the first failed step under **Diagnostics → Progress**. Coverage
gaps and limitations on individual findings have separate counts.

**No findings reported** describes the list. In **Summary**, choose **Open
verification** to see coverage gaps, undecided requirements and unverified
work. For example, a recorded pass can have different answers from two
reviewers. Choose **Compare** with the item ID to open those answers together.
These shortcuts use the recorded answers and do not add issues to the count.
**Open** next to an undecided requirement leads to its review item. If the
original item cannot be matched, check the current review.

If filters hide existing findings, **Show all** resets the filters and includes
duplicates and withdrawn findings. Use **Status → Open** to return to open
findings. This only changes what you see.

1. Open a finding to read the trigger, reported outcome and impact. **Read code first**
   opens the cited source with the analysis hidden. **Show analysis** reveals the
   scenario and the evidence. **Private observation** keeps your own note separate.
2. In **Finding workspace**, choose a source and, if useful, compare revisions.
   The comparison uses the same line numbers in each revision. Only the cited
   revision is highlighted. Check the saved quote if the checkout is unavailable.
3. Check how the claim was verified and what remains uncertain. Expand
   **Counter-evidence** or choose a hypothesis. This is a reading aid. It runs
   no test and leaves the finding, feedback and review decision unchanged.
4. For a bound review, set **My progress** to mark a finding for yourself.
   **Continue reading** on the PR returns to the selected citation. The dashboard
   keeps positions and marks in this tab's session storage and clears stale
   positions when the report changes. If storage is unavailable, they last until
   reload. **Clear reading progress** removes the position and marks for this review.
5. **Draft for author** lets you ask a question, request a test, suggest a change
   or write your own message. Choose timing and check the reference. Each intent
   keeps its own wording. **Copy comment** copies the preview as plain text.
   Private observations and draft text stay in memory and disappear on reload.
   Neither is sent to ARW or GitHub.

**Developer feedback** records a local assessment. **Review actions** opens the
decision controls and publishing preview where available. An approval or rejection
still requires a separate confirmation. Copying a comment does not publish it.

## How caller evidence is collected

### Structural matches

The evidence pack carries available call sites for changed methods and functions, up to three
levels of callers, from a structural index of the repository's Java and Python files (no parser dependency):
comments and string literals are blanked first, declarations are indexed with their line ranges, and a
changed declaration is one whose lines hold an added line at head or a removed line at base. Each call site
names the method that contains it and how sure the match is: **resolved** (the caller imports or shares the
package of the declaring type, or imports the module; or a call within the same class/file) or **name-only**
(another method of that name is possible; not followed further, and dropped for common names such as `get`).
`Other.name(...)` with a type-like receiver other than the owner is not counted. Tests reached through the
callers are added to test impact as `call`.
Every Java/Python file is indexed unless `ARW_IMPACT_MAX_FILES` caps it; a file left out (by the cap, larger
than 400 KB, or unreadable) is counted by directory in the impact section and in the brief, since callers
there are not searched. Call sites are kept per level up to `ARW_IMPACT_MAX_EDGES` (40; 0 = all), the
surest first: resolved calls outside tests, then tests, then name-only matches. The sites left out are counted
("Not listed: N call site(s) ..., K of them resolved calls").

Receivers are typed where the code says so: fields, parameters and locals (`OrderService orders`,
`var x = new T()`, Python `svc = FeeService()`, `o: Other`), `new T().m()` and `T().m()`. A call on a receiver
declared as the changed type is **typed**; declared as one of its supertypes (an interface or base class, as
with Spring-injected interfaces) it is **interface** dispatch; declared as an unrelated type it is dropped.

### Related repositories and indirect references

Beyond calls, the analysis lists references **by name**: configuration files naming the type
(`applicationContext.xml`, MyBatis mappers, YAML/properties, with the method id when present), reflection
(`getMethod("x")`, `getattr(o, "x")`), and **HTTP clients** of changed endpoints (Spring `@…Mapping`,
Flask/FastAPI decorators) found by path in non-handler files. Other repositories are searched when a
repository lists them under `"related"` in `config/repos.json` (configured names, absolute paths, or
`{ "repo": "acme/bff", "ref": "v1.4.0" }` to read the version your service is pinned to): callers that import
the changed type or module, and clients of changed endpoints, read-only at that ref (default: the checkout's
HEAD). The ref is resolved to a sha and frozen with the context. A resolvable caller there (import, typed
receiver, endpoint path; never a name-only match) becomes a caller check like a local one: the reviewer gets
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
of at most 150,000 characters each and displays up to 30 paths. Indirect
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

Setup on the machine that runs `arw` (nothing on the reviewed project's side, no build): a **JDK 11+** with
javac — `java` on PATH, or `ARW_JAVA_HOME` pointing at one — **at least as new as the Java the projects build
with** (javac reads older source, not newer: JDK 11 cannot read records or sealed classes). `arw doctor` checks
it against the Java level of every configured repository (pom.xml / Gradle). The pack says when javac could
not parse a file (that file's calls fall back to the structural match), when the project's Java level is newer
than the JDK, and when a class name is declared in more than one file (separate modules, or Java 8 and 11
variants of one API): javac kept only one of them, so its answers for that name are not used.
`ARW_JAVA_CLASSPATH` (library jars, e.g. from `mvn dependency:build-classpath`) lets more calls resolve; calls
between the repository's own classes need nothing.

Still unknown: generated code, reflection beyond the patterns above, and repositories that are not
configured. `ARW_IMPACT=off` skips the analysis.

## Planning and optional analysis

**Machine evidence.** Before planning, the runtime collects cheap facts and freezes them in the evidence pack
(also `runs/prs/<id>/static.json`, and the Overview tab): GitHub check runs, commit statuses and failing-check
annotations on changed files for the head commit; linter hits on the changed files, marked when they fall on an
added line; and test impact (for each changed Java/Python source, the tests found by naming convention or by a
reference to it, and whether the PR changed them). Reviewers are told these are leads to verify, not findings.
Built-in linters are tools that read source without executing it — a zero-dep `+`-line secret scanner, `ruff`, `semgrep` (using ARW's own pinned `config/policies/semgrep/baseline.yml` or `ARW_SEMGREP_CONFIG`; checkout `.semgrep.yml` is ignored unless `ARW_SEMGREP_ALLOW_REPO_CONFIG=1`), and `pmd` (rulesets from `ARW_PMD_RULESETS`) — and run when they are on
`PATH` (unavailable tools are recorded explicitly as capability gaps rather than silently skipped). Anything else, such as `mypy` (whose plugins execute code) or SpotBugs (needs a build), is opt-in per
repository via `static_commands` in `config/repos.json` (see the example; output lines `path:line: message`,
file paths appended where `{files}` appears). Commands run without a shell, with secrets removed from the
environment, and file names are passed as `./path` so a PR cannot turn one into an option. `ARW_STATIC=off`
disables linters.

Additional runtime controls: `ARW_PLAIN_CONVERT_EFFORT` (default `medium`, for P0 prose-to-JSON conversion), `ARW_CACHE_WARM` (default `off`, opt-in stagger of one lightweight `W1` job to prime prefix caches), `ARW_REBUTTAL_SEVERITY` (default `P3`, challenges `P1..P3` non-suggestion/non-pre-existing clusters in `W3`), and `ARW_MAX_INLINE_COMMENTS` (default `7`, caps inline GitHub review comments with overflow collapsed in the review body).

**Refactor suggestions (opt-in).** With `ARW_REFACTOR=on`, one more model job runs after everything the review
decides: a simplifier (`agents/simplifier.md`) proposes simpler code for the lines the PR added — reuse of an
existing helper, duplication, nested control flow, dead code, an indirection with a single use. Reviewers still
report defects only; this lane is separate and never reaches the recommendation, the gate or the red team. A
proposal is validated like any model output (quotes against the frozen head, replaced lines that are whole and
occur once), then the runtime drops, without a repair call, what replaces lines the PR did not add, lines an
open defect finding quotes, or a replacement that does not measure simpler (code lines, nesting depth, branch
count). Remaining suggestions are checked statically with `ARW_REFACTOR_LINT_GATE` (default `on`): any
suggestion that introduces a new linter/secret hit is marked `BROKEN`, and clean suggestions remain
`UNVERIFIED` (ARW never executes PR code). The report section "Refactor suggestions (not in the verdict)"
shows each suggestion with its numbers and label and counts what was dropped. Stored under
`revisions/<context>/refactor/`. `arw publish` lists non-broken suggestions in the review body (`BROKEN` ones
are not published). `arw feedback` reads back what the reviewer did with each suggestion apart from the
findings; a dropped suggestion is never remembered as a rejected finding. The dashboard shows them under the
findings and as a Refactor step.

**Large PRs.** The whole-diff viewpoints (V0 technical, V1 business) answer one coverage row per file, so on
more than `ARW_VIEWPOINT_FILES` (25) files they are split into parts of neighbouring files (`V0_1`, `V0_2`, …).
Every unit gets a deterministic risk score (changed lines, boundary signals, money/auth/data paths up,
docs/tests down) and units run riskiest first inside each wave, so a budget stop (`ARW_MAX_CALLS`,
`ARW_MAX_INPUT_TOKENS`) leaves the least risky part undone and reported as a gap. Above `ARW_LARGE_PR_FILES`
(60) files or `ARW_LARGE_PR_LINES` (2000) changed lines the report and the dashboard say the PR is too large to
review well and propose a split along the planned units (units sharing files stay together).

**New pushes are reviewed incrementally.** When the PR head moves, the previous plan is kept if the PR still
changes the same files, and a packet from the previous context is carried over when the tool, review items,
spec and policies are byte-identical, the unit is the same, none of its files changed on either side of the
diff, and no file it cites changed. Carried packets (and the rebuttals of their unchanged findings) are
validated against the new frozen sources like any model output; whatever fails runs again. Synthesis
always runs again. `--refresh` forces a full re-plan and re-review.

Useful flags: `--workers N`, `--single-role` (business units get only the business pass),
`--skip-seams`, `--skip-rebuttals`, `--skip-synthesis` (opt-outs are recorded in `validation.json`),
`--refresh` (re-plan and re-freeze). `arw validate` re-checks everything on disk with no model calls.

## Watch repositories and send notifications

Tick **Watch** for a repository in Settings (or set `"watch": true` in `config/repos.json`) and turn
`ARW_WATCH` on: the dashboard polls GitHub every `ARW_WATCH_INTERVAL` seconds (default 300) and queues a
review for every new PR and every new push (reviews of new pushes are incremental). Drafts (unless
`"watch_drafts": true`) and PRs labelled `arw:skip` are left alone; `runs/watch/state.json` remembers what was
queued. Without the dashboard, `arw watch [--once]` does the same in a terminal or from a scheduler (cron,
Task Scheduler). Nothing is published automatically: a person still opens and submits the review.

When a review finishes, `ARW_SLACK_WEBHOOK` (Slack incoming webhook) and/or `ARW_NOTIFY_WEBHOOK` (JSON POST)
receive a summary: recommendation, counts and the top findings' titles, with a link if `ARW_DASHBOARD_URL` is
set. `ARW_NOTIFY_ON` = `findings` (default), `blocking` (P1/P2 or a failed review) or `all`. Webhooks must be
https (http only for localhost); a failed notification is logged and never fails the review. Finding titles
leave this machine, so point them at a channel where the reviewed code may be discussed.

## Learn from submitted reviews

```bash
node src/cli/arw.js feedback --repo your-org/payment-api --pr 123     # after you submitted the review on GitHub
node src/cli/arw.js acceptance                                        # kept / edited / dropped, by severity, label, role
node src/cli/arw.js reject --repo your-org/payment-api --pr 123 --finding B1-business-F1 --reason "inclusive by design"
node src/cli/arw.js memory [--forget RJ-...]
```

`feedback` reads the submitted review back and finds each published comment by its
`<!-- arw:finding=... -->` marker: **kept** (unchanged), **edited** (reworded, or rewritten at the same line
without the marker) or **dropped** (deleted before submitting). Dropped findings, and findings rejected in the
dashboard or with `arw reject`, go to `runs/memory/rejected.json`. Later findings in the same repository and
file that look alike are marked in the report and the dashboard; P3/P4
look-alikes are left out of the published draft and P1/P2 ones are published with a note. The exact finding a
person rejected is never published. Validation never reads this memory, so verdicts stay a function of the
frozen context. Local reviews share memory with the configured repository whose `checkout` is that directory.

"Look alike" is judged by meaning, offline and deterministically: the best of word overlap, **concept** overlap
(stems folded into review vocabulary — threshold/limit/edge → boundary, float/rounding/decimal → precision,
None/null/missing → missing, …) and the **code anchor**: same file, same enclosing method (from the structural
index), and either the same code to change (`fix.asis` identifiers) or the same checklist item/requirement.
The same method alone is not enough, since two different defects often share one. Each match says why
(`same code`, `same concern`, `same words`).

The conversation after submission is read too: replies in each comment's thread (with a hint when a reply
disputes the finding — "by design", "won't fix" — or reports it fixed) and, through GraphQL, whether the thread
was resolved or became outdated. A dispute is shown and counted, not remembered as a rejection: only the
reviewer's own decision suppresses a finding.

## Numbered citations and repair history

For a standard review with targeted Codex packets and native output schemas
disabled, `ARW_NUMBERED_PATCH=on` lets a technical reviewer cite displayed
diff lines by file key and line range. `context` can also include unchanged
head lines from assigned files. Both modes are opt-in. The default is `off`.
The extra context can send more source text to your model provider. Check
your project's data policy before enabling it.

The runtime expands references against the frozen source. If a reference
fails, the reviewer may be asked to select a verified range for that slot or
decline. A matching quote alone cannot establish the claim. ARW checks the
complete packet again and records attempts in the private run directory.

* `ARW_JSON_RECOVERY=shadow` measures supported delimiter repairs on a copy.
  `on` lets the repaired candidate go through validation. The default is
  `off`. Duplicate keys remain invalid.
* A repeated invalid answer with the same errors and repair scope can skip
  redundant retries. When a protected draft first exposes a narrow question
  on the last ordinary repair, that question can use the remaining fresh
  attempt. This does not increase the total number of logical attempts.
* The repair history tracks identifiable findings within a job. A missing,
  ambiguous or changed identity can leave a packet `INCONCLUSIVE`. Check
  the gaps and the original sources before deciding how to proceed.
  `RETAINED` means the protected fields survived. It says nothing about
  whether a defect is real or the review has been approved.

## Retrospectives and checklist mining

```bash
node src/cli/arw.js retro --since 30 [--save]       # where calls and tokens go, what the validator rejects, who finds what
node src/cli/arw.js checklist propose               # checklist changes mined from kept and rejected findings
node src/cli/arw.js checklist accept add-1a2b3c4d --text "Money is rounded to the currency unit before it is stored."
```

`retro` reads run directories only: calls, repairs and first-try acceptance per job kind, the most common
validator rejections (receipts keep a sample of the errors), findings per reviewer with how many people kept or
dropped, budget stops and executor failures, plus rule-based suggestions that name the evidence they rest on.
One example of a repair is a shortened input ID (`"evidence"` for
`"evidence-pack"`), which the runtime now completes itself.

`checklist propose` suggests three kinds of change: **add** (the same kind of defect kept in two or more reviews
with no checklist item behind it), **avoid** (look-alike findings rejected in two or more reviews become a
"Do not report" line) and **revise** (an item whose findings are mostly rejected). Accepting writes the line
under "## Learned from reviews" with the next free `CK-<CAT>-<n>` id; the new policy hash refreshes later
reviews. The dashboard's **Insights** page shows both, with one-click accept.

### Tokens per completed review

On **Insights**, choose a period and expand **Tokens per completed review**.
Open a review in the list to inspect its current **Diagnostics → Cost**.
The panel reads saved results on demand. **Refresh costs** checks them
again without starting a job.

Each row uses one current validation and the planning and review receipts
that agree with its counts. The period follows the latest recorded phase
or the creation date, so a review can include calls outside that period.
The retrospective above can include older revisions. Local diffs have a
separate calculation. Ticket work, separate reviewer sessions and
repository reviews are outside this panel.

If a completed review used 100 tokens and an unfinished one used 200,
the pair cost 300 tokens per completion. Cache hits and retries are
already included. A third review missing usage stays in the reported
counts, outside both sides of the ratio. With no completed reviews in
the fully measured group the ratio is unknown. Open **outside the totals**
to see why a saved row could not be included.

Completion requires a passing execution, complete work and no gaps. It
does not establish that the code is correct. These counts describe
saved snapshots across potentially different tools, models and changes.
They cannot establish a bill, savings, return on investment or a controlled
comparison between versions.

### How much input came from cache?

Open **Diagnostics → Cost**. Read **Input from cache** for planning
and review together. Divide cached input by input tokens in the same
scope. For example, planning with 20 input tokens and no cache hits,
then review with 60 cached out of 80 input tokens, gives 60% overall
and 75% for review. Cached input is part of input. Repair tokens are
also included in the total. A percentage alone cannot tell you what
you paid.

Check the two stages separately if one receipt file is missing or
disagrees with the saved counts. A stage with matching receipts can
still show its own rate. A missing count is unknown. Zero input has no
rate. **Calls** covers only the recorded calls. Its **Input share**
column shows how much of that input went to a group.

In **Calls**, start with **Where uncached input went**. Up to three
labels show the largest shares of uncached tokens across all recorded
calls. The remaining labels share a subtotal. Each cache rate uses
the label's own input as the denominator. A high rate can still leave
a large amount of uncached input. Repairs are included once.

Choose the button on a label to replace the filters and inspect its
receipts. **Back to input summary** returns to the groups. If a call
lacks an input or cache count, use **View calls with unknown cache**
to check the affected receipts. The summary ranks labels only when
these counts are available for every recorded call.

Choose **See individual calls** to keep your filters. Rank job labels
by **Uncached input** to explore the whole list. A label can cover
multiple attempts. Each receipt shows its own input, cached input and
output, then its cache rate and uncached input when available. Filter
by **Retries** to inspect extra attempts. Avoid adding their tokens to
the total again. Narrow screens keep labels beside their values.

In Reviewer mode, the session total includes preflight. The packet
stages below it cover only part of that work.

### Which jobs used the tokens?

Open **Diagnostics → Cost → Cost by job outcome**. If every job passed
and the review is still incomplete, choose **Check coverage gaps**.
A returned result can leave a caller or a required check unresolved.
If jobs did not pass, expand **Unfinished jobs** to find the most
expensive one and its first recorded error, then use **See calls** to
inspect individual attempts. A job with no recorded call may be waiting
on another job or using an earlier result.

The two job groups, planning and other review work such as synthesis
share one total. Follow-up tokens are already included. For a job
with calls costing 100, 20 and 10 tokens, the total is 130. The two
follow-ups cost 30. The 120 tokens spent before the last call answer
a different question. None of these amounts predicts savings.

The dashboard separates the final result only when it matches the
last call alone. A gap in the attempt sequence, unreliable timing or
a change of execution makes the follow-up cost unknown.

Older reviews can match a receipt to a file without proving the file
is unchanged since validation. The dashboard flags those reviews.
If the counts are incomplete, a saved binding fails or the assignments
cannot be reconciled, the breakdown stays unavailable. The copied
cost snapshot keeps its original format.

[Documentation index](README.md)
