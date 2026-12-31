# Agent Review Workflows (ARW)

ARW reviews a Git diff or a committed repository snapshot and writes a Markdown report. Each finding points to
the lines a reviewer should inspect. The report also lists checks that the
review could not complete.

Use the CLI or the local dashboard. You choose the pull request, inspect the
evidence and decide what to share. A model can propose a finding. ARW checks
that its quotes match the pinned source. You still need to check the conclusion.

[Installation](docs/setup.md) · [Review one PR](docs/reviewer-implementation.md) · [Project stage checks](docs/stage-check.md) · [Documentation](docs/README.md) · [Contributing](CONTRIBUTING.md)

## Quickstart

Run these commands from the ARW checkout with a supported Node.js LTS release (22, 24 or 26) and Git.
Core review needs no npm dependencies. Choose the example that fits your task.

```bash
# Explore a sample review. Press Ctrl+C to stop the demo.
node src/cli/arw.js demo

# Check your environment and inspect a staged diff without a model.
node src/cli/arw.js setup --check
node src/cli/arw.js check --offline --local ../payment-api --mode staged

# After configuring Codex, send the staged changes for a model review.
node src/cli/arw.js review --local ../payment-api --mode staged
```

Replace `../payment-api` with your own Git checkout. Stage the changes you
want to review first. The demo uses a synthetic PR. An offline check reports
possible issues and test coverage hints. Neither command needs a model account.

For a model review, follow [Setup](docs/setup.md) to choose a provider and a
`fast` or `thorough` preset. A review can send source code and ticket text to
your provider. Keep `runs/`, local settings and exported reports private.

### Review a GitHub pull request

Sign in with `gh` and [map your local clone](docs/setup.md#map-the-repository-before-your-first-pr).
Start the dashboard with `node src/cli/arw.js ui` and open
[localhost](http://127.0.0.1:8787). Choose **New review**, enable **Reviewer
mode (pilot)**, enter the PR number and check the limits. The CLI equivalent is

```bash
node src/cli/arw.js review --reviewer --repo your-org/payment-api --pr 123
```

Reviewer mode saves a local decision. Each session starts when you request it.
For a pending review on GitHub, use the [standard PR workflow](docs/review.md).

### Review an entire repository

Open **Tickets, repositories & tools → Repository reviews** in the inbox, or preview a local checkout
without a model. This reads the committed Git tree at `HEAD`.

```bash
node src/cli/arw.js review --all-source --local ../payment-api --dry-run
```

Check the file inventory, exclusions and minimum number of calls before
starting. A live review sends eligible source to the configured provider.
See [Repository review](docs/repository-review.md) for limits and continuation.

For a standard PR, open **Diagnostics → Progress** during review to see the
share of input served from cache and the uncached token count. Both use
recorded review calls including repairs. Planning and calls still in flight
are excluded. Missing input or cache counts make both values unknown.

For a multi-module Java change, open **Diagnostics → Plan → Java source group**.
Choose a folder to see its planned `.java` files under `src/main/java` and
`src/test/java` together. **Other paths** keeps everything else accessible.
Use **Needs attention** to find unassigned files or incomplete or unknown
required jobs. Group totals describe the full plan even while you search.
The folders reflect paths only. A zero test count does not establish missing
coverage. Selecting a group leaves the review scope unchanged.

### Discover business flows from two local revisions

In **Review inbox → Business discovery**, select a Java server and revision,
then choose **Inspect Java scope** to check the layout before tracing.
This standalone job lists conventional Java source roots, controller filename
counts and OpenAPI YAML candidates at the pinned commit. It saves paths and
counts locally. It needs no client, model, JDK or parser installation.
Nested roots appear in the inventory but are outside the current flow tracer.
A matching name alone does not prove an API binding. Incomplete listings
fail the job, including invalid path encoding or a tree listing over 128 MiB.

Select **Check Maven declarations** before inspection to look for literal
`inputSpec` or `specificationUri` paths in plugin executions in the nearest
ancestor `pom.xml`. Install or update the optional route parsers first.
ARW reads pinned Git blobs and saves declaration locations without running
Maven. Profiles, inheritance and property expansion other than a leading
`${project.basedir}/` are unsupported. Duplicate matches remain unverified.
Test paths are flagged. Confirm the intended contract before tracing.
A declaration alone does not establish deployment or client compatibility.

For flow tracing, select two configured checkouts.
Choose HEAD, a local branch, a full remote-tracking ref or a full commit ID
for each. For example, enter `master` on both sides. ARW pins local commits
before queuing. It does not fetch, build the projects or include uncommitted
changes. No PR, saved review, SPEC or model is required.

Open **Check a reviewed diff** on a saved report to find writes that cite
lines added in a completed review. Choose a review and click **Compare
added lines**. The panel appears when the inbox lists a completed review
for either repository. The repository name and full head commit must match
the saved client or server. A local branch or range needs the same configured
repository name. Staged changes, restricted reviews, Reviewer attempts and
older records without enough identity information are unavailable.

Expand a match to see the exact file and line, the static path and the flow
brief. For example, two edits to a shared OpenAPI field can appear in both
create and update operations. Check the full diff too. Moved code can match,
and deletions, files without an index and changes outside cited lines can
still matter. The comparison reads saved data and does not start a review.

For an API review, **Other writes with additions in the same Java method**
shows additional operations when the cited call itself is outside the added
lines. Compare the added lines with the call in the controller or service.
The declaration can include annotations, the signature and comments. This
is a navigation aid, not evidence that behavior changed. New discovery
reports reuse the Java index at the default analysis level. Older reports,
unresolved calls and overlapping or nested methods may lack ranges. Exact
line matches remain available. Running discovery again creates a separate
report. Reports with different digests still conflict in automatic comparisons.

Expand a write and choose **Read or copy the flow brief** to prepare a
plain-text draft from the saved report. It separates source observations,
unexecuted manual tests and questions for the product owner. Check source
locations and both revision IDs before sharing. Copying includes repository
names, paths and field details. This does not approve a SPEC or run tests.

Expand a write to inspect the component after an awaited request or in
paired RxJS next/error callbacks. Direct navigation helpers may appear
alongside their call sites. These are static paths. A catch can also handle
a later exception, and a stream can recover before the component sees an
error. Filter for unknown response handling to find unsupported patterns
or older reports without this evidence.

Choose **With input rules** to inspect Angular signal form declarations
for a write. ARW follows a direct submission action to a named schema in
a relative `*-form.ts` or `*.form.ts` file. It lists supported required,
length, digits and whitespace checks with their source lines. Other
statements need manual review. Missing links do not imply unrestricted
input. These rules do not establish API enforcement or product intent.

Use **Form field** to find writes with a cited form rule for the exact
field name in this report. For example, choose `telephone` to compare the
create and update forms. Each write shows its own rules and any paired
API length limits. A shared name does not establish a shared meaning.
Counts cover the entire report. **Show** narrows these results by write,
so a length difference may concern a different field. **Show all writes**
clears both filters. Fields without linked rules may be missing.

After testing a write, expand **Compare a field after a manual test**.
Use disposable test data. Enter the expected value, what was sent and what
you read back in the same format. Confirm the record and completion before
comparing the readback. HTTP status alone cannot prove persistence. Only
exact single-line text is compared. Missing values remain unknown. ARW
keeps these inputs in the open panel and excludes them from copied briefs,
saved reports and review decisions. Closing the check or changing filters
clears them.

Use **Date formatting** when available to trace a date from an Angular
signal form to the HTTP body argument. Expand **Check date** on the write
to inspect the source. The brief includes a manual check for typed input,
the picker and the value after reload. This recognizes a single same-name
field formatted with Moment as `YYYY-MM-DD` in a direct submission.
Other transformations, interceptors and stored values remain unverified.
Run discovery again to inspect jobs saved before this check was available.

**Paired length limits** shows same-name form and JSON request fields
with explicit minimum and maximum lengths on both sides. Choose
**Different length limits** to focus on disagreements. Expand a field
for ASCII boundary cases and the source lines behind each limit. Verify
the serialized value and actual response separately. Other constraints,
transformations and fields without paired limits remain unchecked.

Open **Compare with a saved report** on a completed job. Pick a baseline
for the same client and server repositories. The open job is the current
side. Compare changes in form and API length limits, inspect both sources
and try the suggested lengths. **Not compared** lists ambiguous or missing
matches. A changed limit alone cannot tell you whether a write succeeds.
Check the outgoing request and read the saved value back after reloading.

When both revisions differ, choose **Compare all four pairs** to see
the baseline, the current pair and both mixed versions. Choose a write
and field to inspect the form and API sources. If a mixed report is
missing, run discovery for the exact commits under **Check revisions**.
The comparison only reads saved reports. Matching lengths alone do
not establish release compatibility.

Install the optional parsers in ARW with
`npm ci --ignore-scripts --prefix tools/route-parsers`. Use JDK 11+ for the
Java steps. You can also run the job directly, for example
`node src/web/discovery.js team/web master team/api master`.

Open the completed job under **Jobs**. Filter **Missing steps** to find
gaps. Each detected write can show a component caller, client request,
OpenAPI operation, controller call and repository call. Labels come from
the API summary or client method. Check the pinned snippets before using
these candidates to draft business rules. Method names alone cannot prove
runtime routing, authorization, transaction outcomes or business intent.

This covers the Angular and OpenAPI subset below, direct relative service
imports with field injection, and Java controllers calling a service with
one matching implementation and a save or delete call. Component and Java
scans each allow up to 1,000 files under `src/app` and `src/main/java`
respectively, with the same Git read limits as route matching. Unsupported
steps can be absent. Read flows, background jobs and other frameworks are outside
this view. Dashboard reports include source lines in `runs/.jobs` and are
unavailable in restricted mode. Treat these local files as private.

After a PUT or PATCH, open **How can I check the saved value?** when
available. The flow brief includes the same manual check. For example,
after updating `/owners/{ownerId}`, use the same ID for the suggested GET
in an authorized test environment. Wait for processing to finish, check
the record identity and compare the value with the request and the screen
after reload. ARW never sends the request or assumes the write succeeded.

New discovery jobs look for a GET with a 200 response on the same OpenAPI
path ending in a parameter. Both operations must declare the path IDs
directly. The hint requires unambiguous operation IDs and source lines.
Older reports, unsupported declarations and other paths have no hint.
This does not rule out another way to read the record.

### Check a bulk action

In **Review inbox → E2E review**, open **Check a bulk action** to see which
items appear or disappear after a reload. You can use it without saved reviews.
Use anonymized test data from one completed action and the same list filter
and page range. For example, try the following captures.

| Field | JSON |
|---|---|
| Requested IDs | `["A","C"]` |
| Item results | `[{"id":"A","success":true},{"id":"C","success":false,"error":"rejected"}]` |
| Visible right after | `["B","D"]` |
| Visible after reload | `["B","C","D"]` |

Confirm the scope and choose **Compare lists**. C reappeared after reload.
Check the filter, concurrent edits and server state before calling it a bug.
Only requested IDs appear. Missing replies show **No result**. Use an empty
array for a known empty list. Leave the check unfinished if a capture is missing.
Each array accepts up to 10,000 entries and one million characters. Use unique,
case-sensitive string IDs and error codes of 1–128 ASCII letters, digits or
underscores, with dots, hyphens and colons also allowed after the first character.

For a single observation in a version cell, put the first two arrays on one
line each in **Request** and **Response** to open **Check this bulk action**.
The original row is still included in copied observations. Extra snapshots
stay in the tab and clear when the check closes. They do not affect findings,
SPEC links, test verdicts or approvals.

### Compare a client and server before release

In **Review inbox → E2E review**, choose two completed reviews from different
repositories (PR, local branch or commit range). **Load revisions** checks
the saved review bindings and shows the base and new commit on each side.
The base may be a merge base. Confirm it is the version you want to test.
A branch moving later does not update a saved review.

Leave **Shared SPEC** on **Source only** or choose a saved SPEC or lightweight
requirements before loading revisions. To write one separately, open
**Create standalone SPEC** and reload the inbox after saving it. Pick a criterion
to compare its Given, When and Then with the inputs frozen for each review.
Exact wording can connect different IDs. Reused IDs alone never establish a match.
Check inferred criteria and review-time approval separately. A shared reference
does not regrade either PR or automatically assign test results to a requirement. Reload after
changes. Unknown means the input could not be verified, including missing or
duplicate criteria, over 1,000 criteria or a frozen input larger than 4 MiB.

Expand **Review items** to see which criteria link to items on both sides,
one side or neither. Filter the list and select an ID to inspect the wording
and results. A link can point to an unresolved item. Some criteria only apply
to one side. Neither the link count nor its absence establishes test coverage.

For a unique wording match with recorded checks, choose **Show review evidence**
on either side. Expand a role's references and select a file to compare its
saved quote with the cited lines at the review revision. A saved quote can
remain visible when the checkout is gone. Unmatched answers cannot supply
citations. These are references recorded by each review. They do not establish
a connection between the two code paths or prove a test ran.

**Angular writes and OpenAPI** is optional. To enable it, run
`npm ci --ignore-scripts --prefix tools/route-parsers` in ARW and restart the
dashboard. Run `node --test tools/route-parsers/check.js` to check the parsers.
Choose **Find write routes**, a base/new combination and a call. Select the
file links to inspect the pinned Git lines. A shared SPEC is optional.

This reads regular Git blobs from both checkouts. It looks for direct
`this.http` POST, PUT, PATCH and DELETE calls in `src/app/**/*.service.ts`
with an injected Angular HttpClient, a literal `REST_API_URL` in
`src/environments/environment.ts` and simple entity paths or local URL
templates. It compares the literal server root, method and path shape against
one OpenAPI 3 `openapi.yaml` or `openapi.yml` with a single server and operation
IDs. Other callers can be absent. Dynamic bindings, overrides, ambiguous
routes and missing checkouts may leave results unresolved or unknown.
Limits include 100 service files, 1 MiB per file, 5 MiB per Git read and
500 declarations per side per revision. These are static candidates. Check
production settings, path parameter values, payloads and execution separately.

In **Client write**, **length changed** marks a difference between the base
and new server for the same method, route, operation ID and local JSON
request schema. Inspect the schema reference and bounds on both revisions.
Try the suggested lengths with otherwise valid data. Only direct string
properties with explicit minimum and maximum lengths are compared (up to
50 per operation and 500 per revision). Added or removed fields, composed
schemas, other media types and response bodies are outside this comparison.
A shared length need not satisfy a pattern or other business rules.

**Field length changes** compares literal min/max declarations in saved patches
(up to 4 MiB, 50,000 lines and 200 declarations each). It looks for single-line named HTML
text or tel inputs, adjacent Angular minLength/maxLength rules and simple
YAML string properties. All four sides need a matching field name. Select
the source for each ambiguous declaration. Check the route and payload first.
Try the suggested lengths on each version pair, including the baseline.
Other validators, encoding, storage and runtime behavior remain unchecked.
Missing, unsupported or unverifiable excerpts leave the comparison unknown.

Use **Copy four rows** to prepare a spreadsheet for one scenario. Keep the
repository IDs and full SHAs. Paste tab-separated rows without a header,
one PBI per comparison, up to 1,000 rows and 1 million characters.

| Columns | Values |
| --- | --- |
| 1–2 | PBI and scenario ID. Use a separate scenario for each test case. |
| 3–6 | Client repo, client SHA, server repo, server SHA. |
| 7–8 | Request and response summaries, e.g. POST /orders and 202 PENDING. |
| 9–11 | Expected user-visible result, observed result and test evidence ID. |

With a shared SPEC, **Compare outcomes** lets you manually link one criterion
per unique observation. Different version pairs may need different outcomes.
Only criteria whose Then text exactly equals Expected are offered. Verify
Given and When yourself. Missing or duplicate observations cannot be linked.
Use **Copy linked observations** before editing, reloading or comparing again.
The JSON includes all supplied rows, including unlinked ones. Keep it private.
Paste it into Test observations with the original SPEC and reviews to restore
the links. A checksum detects changes to the rows, links, SPEC version or
review snapshots. Anyone can recompute it. It provides no proof of execution.
Plain tab-separated input always starts unlinked.

**Compare outcomes** uses exact text equality for the last two results.
Enter only sanitized summaries. Omit missing combinations. Duplicate and
conflicting records stay unresolved. Check both mixed versions during a
rolling deployment. A mismatch on both base and new pairs may have different
causes. The comparison stays in this tab. ARW checks review artifacts but
cannot authenticate pasted test results, run the application or approve
a release from this screen.

### Read the result

1. Check the head commit and the report status. A partial review can contain
   useful findings and still leave entire files unchecked.
   If **Investigation requested** appears under the recommendation, expand it
   to see which review unit raised a question and why. Check the code even
   when there are no blocking findings. These model notes do not change the
   recommendation, finding counts or your decision.
2. Open a finding or choose **Read code first**. Follow the cited lines to the
   caller and check what could contradict the claim. The [dashboard guide](docs/review.md#read-a-finding)
   explains how to resume at the same line and draft a question for the author.
3. Open **Review analysis** to inspect unresolved checks, record feedback or
   see which tasks consumed the most tokens. A feedback label leaves the
   approval decision unchanged.

## Compare a Maven test report with a review

In **Coverage → Items → Compare test results**, choose **Copy test request** to get
the saved criterion IDs, commit and review ID. The comparison needs a completed,
bound review with readable criteria. Keep the review ID with the test request.
Use the actual tested Git revision from the CI checkout. Never relabel an old report.

For a Maven Surefire test named `demo.CartTest.appliesDiscount`, set these properties
when the trusted CI job runs the tests. Replace AC1 with the criterion that the test exercises.

~~~sh
mvn test "-Darw.head=$(git rev-parse HEAD)" "-Darw.review=$REVIEW_ID" \
  "-Darw.ac.demo.CartTest.appliesDiscount=AC1"
~~~

Open **Compare Maven Surefire XML reports**, select the original
`target/surefire-reports/TEST-demo.CartTest.xml` and choose **Compare XML**.
For a byte comparison, enter the file SHA-256 recorded separately by trusted CI
before comparing. Matching bytes alone cannot verify who ran the tests.
Keep XML private. It may contain system properties and logs. The browser reads
it locally and shows declared outcomes separately from review verdicts.

Use one flat UTF-8 Surefire suite per file (tested with 3.2.5), up to 2 MiB and
1,000 unique tests each. Map one criterion per class and method. Several tests
can map to one criterion. Unmapped tests remain separate. For parameterized
names, retries or other runners, use the spreadsheet option with distinct test
IDs and the original commit and review ID.

Choose **Show failures only** to isolate failed tests and execution errors.
The total includes unlinked failures. Excluded rows stay visible as warnings
and do not count. **Show all results** restores skipped, blocked and passing
tests and criteria without a matching result.

Open **Review notes** under a criterion to compare the reported tests with
the saved review. Expand a reference to inspect the cited code. If the review
matched but a test failed, check the test setup and inputs against the path
described in the note. A related rule may cover several criteria. These
links do not change review results or establish why a test failed.

In **Coverage → Items** or in the test comparison, expand a linked finding
to read its scenario, impact and citations without leaving the report.
Check its review state and cluster before counting separate issues.
ARW requires a complete review, verified artifacts and an explicit link
from the same unit and role that answered the item. An absent link does
not mean the code is defect-free. Check **Findings** for the full list.

### Check for missing tests against a CI plan

Two modules may test the same requirement. A passing API test can leave the
worker scenario untested. Open **Check planned tests** in the XML comparison
and select the independent [check-stage plan](docs/stage-check.md) used by CI.
For example, save this as `plan.json` before running the tests.

~~~json
{"links":[
  {"ac":"AC1","decision":"D1","scenario":"SC1","component":"api","test":"demo.CartTest.appliesDiscount"},
  {"ac":"AC1","decision":"D1","scenario":"SC2","component":"worker","test":"demo.CartTest.appliesDiscount"}
]}
~~~

Set `arw.module` to the component and `arw.plan.sha256` to the lowercase SHA-256
of the original file bytes in each suite alongside the existing review and
criterion properties. Compute the digest in trusted CI before execution.
Never retrofit a new digest onto old results.

Use exactly these five ID fields with one scenario per module and method,
up to 10,000 links and 16 MiB. Missing tests, unexpected mappings and
unlinked tests stay separate. Open **Reported scenarios** for individual
outcomes. A skipped or failed test counts as reported. A digest match alone
cannot establish execution or provenance. Run the independent CI status
rule and keep human approval separate.

### Compare reports from multiple Maven modules

Configure a stable, distinct module ID in the Surefire plugin configuration.
For example, when artifact IDs are unique across the build, use this block
inside the plugin's configuration element. Keep the other properties above.

~~~xml
<systemPropertyVariables>
  <arw.module>${project.artifactId}</arw.module>
</systemPropertyVariables>
~~~

Select multiple reports, or use **Add another folder** to pick files from
another module. ARW reads only selected files. Test identity includes the
module, class and method. Repeated tests in one module, mismatched commits
or review IDs, or any invalid report block the whole comparison.

Paste one SHA-256 per expected file, in any order, from the independent CI
artifact list to catch missing or extra files. Without that list ARW cannot
tell if reports are missing. A match only accounts for the files in the list.
For more than 100 files, 32 MiB or 10,000 tests, compare smaller groups
and use a separate digest list for each group.

## Keep code excerpts after a PR review

For one completed, unrestricted PR with an ARW-managed detached worktree,
choose which code you want to read later. A PR can have no findings and
still have code cited under **Coverage → Spec**.

| Keep code cited by | Preview |
|---|---|
| Findings | `arw archive owner/name 123` |
| Findings and SPEC answers | `arw archive owner/name 123 --include-spec` |

Inspect the path and byte estimates. With `--include-spec`, `citations`
counts all selected code references and `specCitations` counts the ones
from SPEC answers. Overlapping ranges share storage within a file and
revision. The original input quotes stay in the review.

Stop editing the worktree. To proceed, repeat the same command with
`--apply`. For example, to keep both sets of excerpts, run
`arw archive owner/name 123 --include-spec --apply`.

Apply saves compressed source excerpts under the current review revision,
checks them, then asks Git to remove only that worktree. Changed, untracked
or ignored files, a busy run or an unverifiable citation stop the operation.
The dashboard labels saved ranges **Archived excerpt**. These local copies
include up to eight surrounding lines on each side and may contain private
code. Protect them like the rest of the run. The checksum detects accidental
changes and does not authenticate the author.

If the SPEC has no code citations or ARW cannot match an answer to the
reviewed items and packets, `--include-spec` stops and keeps the worktree.
Older archives can only show ranges they already saved. This command
cannot recover an excerpt after its worktree is gone.

Only code from the primary repository is supported. Related-repository
citations, reviewer sessions and local diffs are unsupported. Other lines
and operations such as revalidation still require a checkout. The command
keeps decisions and attempts unchanged. Ordinary `clean` does not create
an archive.

## Before starting a large PR

Enter one PR number in **New review** and choose **Check PR size**. Alongside
GitHub's file and line counts, look for a saved standard review. It shows
past planning and review calls, input tokens, cache share and uncached input.
Open the saved review in a new tab and choose **Diagnostics → Cost** for details.

**Same head** compares the full commit IDs. The base, settings and review
scope may have changed. Past usage does not predict the next bill. The check
never starts or skips a review. It excludes local diffs and Reviewer sessions.
If the saved record or token counts cannot be matched, size still works.
Missing cache data appears as unknown.

## SPEC selection per PR

In New review, use standard PR review and enter one or more PR numbers.
Auto uses normal ticket discovery and the configured PR intent policy.
Paste SPEC accepts text or Markdown per PR without a ticket key. Use Deep
Audit for this mode. The dashboard stores the input locally and processes
it with the configured model. A change of repository, PR number or text
creates a separate reference. If extraction fails the affected review stops.
For standalone use, open Tickets → New SPEC or ticket, paste text and leave
the key blank. You can link the generated reference in a later review.
Link ticket uses a ticket key (`--ticket PAY-12`). Check its SPEC and approval
before relying on it. Code only (`--code-only`) skips both ticket discovery
and PR intent, including previously saved intent. It does not change review
depth. `--no-pr-intent` alone still allows ticket discovery.
Selections belong to PR numbers in the current repository. Check them before
starting the queue. Reviewer sessions retain their separate single-PR rules.

When a SPEC changes while the dashboard is open, read the current version
before approving or rejecting it. The original tab keeps your unsent note.
Dashboard API clients must send the ticket detail's `spec_version` as
`expected` on a SPEC decision. A conflict requires checking the ticket again.

## PR-derived ticket keys

Automatic intent and `arw ticket --from-pr owner/name#123` use a key
derived from the full repository name and PR number. Use the key ARW
prints. A legacy draft is reused only when its intake source identifies
the same PR. An explicit key already belonging to another source cannot
be replaced by PR intake. Concurrent ticket writers must wait for the
current writer to finish. If interrupted, check the process and ticket
directory before recovering an abandoned `owner.lock`.

## From spec text to review items

Suppose a ticket says “Waive the fee for totals above 100.” At exactly 100,
the fee still applies. A change from `>` to `>=` would break that boundary.
ARW derives review cases from the ticket's rules.
You can approve or reject the spec before using it to review a change.

If you start with a diff alone, the reviewer can flag the changed comparison.
The diff alone cannot tell you which threshold the business intended.

## Payment data in reviews

Use `ARW_PAYMENT_DATA=restricted` before starting ARW on a checkout that may
contain card data. This applies to every model job, including clean-looking
prompts. It requires fresh Codex sessions with tools disabled. Images, session
resume, custom executor modules and Copilot are rejected. Payment jobs
ignore user configuration even when `CODEX_USE_USER_CONFIG=1` and use a
separate private Codex home. This also applies to a payment marker detected
in auto mode. Ordinary jobs can still use the configured profile.
For PR review and rebuttal, ARW may supply numbered excerpts from related
source and tests at the frozen Git revision. It considers up to 12 additional
files per dossier, skips files over 128 KiB or containing recognized sensitive
values, and uses the remaining dossier budget. A name match alone does not
prove a call is reachable.
Missing context can leave checks incomplete. Keep this setting when restarting
a PR or local review in the same run directory. ARW refuses to reopen a
restricted run in auto mode, including after a refresh or a new push.

Use the usual `arw review`, `arw ticket` and `arw ui` commands. Payment
jobs use default Codex credentials unless `ARW_PAYMENT_PROVIDER=byok`.
For a third-party HTTPS Responses provider without an OpenAI subscription,
follow [payment BYOK setup](AI-SETUP.md#payment-byok). The payment worker
receives only the selected provider key in a fresh home without user TOML or
login files. In auto mode regular jobs still need their own working credentials.

The default `auto` mode filters recognized text in prompts and graph tool
responses and restricts prompts with payment markers. A normal tool-enabled
worker can still read an unfiltered file. Never rely on detection alone for a
payment repository. The filter recognizes common PAN formats, track data and
named fields such as CVV, PIN, expiry and cardholder name. It can miss encoded,
split or unlabelled values and can mask long numeric identifiers. Keep live
account data out of review inputs and local evidence. This filter does not
sanitize Git history or existing artifacts and does not establish PCI DSS
compliance.

## Documentation

| Task | Guide |
| --- | --- |
| Install ARW or connect a provider | [Setup](docs/setup.md) · [Assistant runbook](AI-SETUP.md) |
| Check a commit or configure CI | [Offline checks](docs/offline-checks.md) |
| Review all committed source at one revision | [Repository review](docs/repository-review.md) |
| Review one PR and record a decision | [Reviewer mode](docs/reviewer-implementation.md) · [Compare sessions and assess findings](docs/review-analysis.md) |
| Work from a ticket or prepare a GitHub draft | [Standard review](docs/review.md) |
| Trace a finding back to the code | [Architecture](docs/architecture.md) · [Caller analysis](docs/flow-impact-explorer.md) |
| Change review settings or diagnose retries | [Configuration](docs/configuration.md) · [Model and context settings](docs/model-settings.md) |
| Measure a change to ARW | [Evaluation](docs/evaluation.md) · [Reviewer experiments](docs/reviewer-experiments.md) |

See the [documentation index](docs/README.md) for the remaining guides,
benchmarks and design notes. Run `node src/cli/arw.js --help` for the CLI reference.

## Development

Run `npm run test:fast` for offline checks covering evidence, recovery,
review reports and dashboard interactions. Run `npm test` for the full suite. `npm run doctor` makes a live model call. See
[Contributing](CONTRIBUTING.md) for test fixtures and submission checks.

[MIT license](LICENSE)
