# Business discovery and release checks

Start in the [local dashboard](../README.md). Choose a task based on the evidence you have.

| What you have | What you can check | Where to start |
| --- | --- | --- |
| A Java checkout | Source roots and candidate OpenAPI files | [Inspect Java scope](#inspect-the-java-server) |
| An Angular client and a Java server | Where a write could travel and which steps are missing | [Discover flows](#discover-business-flows-from-two-local-revisions) |
| A saved flow report | [Added lines](#match-a-reviewed-diff), [form rules](#inspect-form-rules-and-dates), [saved values](#check-a-saved-value) or [version pairs](#compare-saved-flow-reports) | **Jobs** |
| A request, item results and two list snapshots | Which items reappear after a reload | [Check a bulk action](#check-a-bulk-action) |
| Two completed reviews | Which version pairs to test and how to record results | [Compare client and server](#compare-a-client-and-server-before-release) |

Discovery reads source and saves local evidence. To establish what happened at runtime,
check the actual request, response and saved state in an authorized test environment.
Keep reports and copied observations private.

## Discover business flows from two local revisions

### Inspect the Java server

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
ancestor `pom.xml`. First [install or update the route parsers](#install-the-route-parsers).
ARW reads pinned Git blobs and saves declaration locations without running
Maven. Profiles, inheritance and property expansion other than a leading
`${project.basedir}/` are unsupported. Duplicate matches remain unverified.
Test paths are flagged. Confirm the intended contract before tracing.
A declaration alone does not establish deployment or client compatibility.

### Install the route parsers

Install the optional parsers in the ARW checkout. Restart the dashboard after
installation. Java flow tracing also needs JDK 11 or later.

```bash
npm ci --ignore-scripts --prefix tools/route-parsers
node --test tools/route-parsers/check.js
```

### Trace a write

Select two [configured checkouts](setup.md#map-the-repository-before-your-first-pr)
from different repositories in **Business discovery**.
Choose HEAD, a local branch, a full remote-tracking ref or a full commit ID
for each. For example, enter `master` on both sides. Choose **Discover flows**.
ARW pins local commits before queuing. It does not fetch, build the projects or include uncommitted
changes. No PR, saved review, SPEC or model is required.

To run discovery from the ARW checkout and print JSON to the terminal, replace
the repository names and branches in this example.

```bash
node src/web/discovery.js team/web master team/api master
```

For a dashboard run, open the completed job under **Jobs**. Filter **Missing steps** to find
gaps. Each detected write can show a component caller, client request,
OpenAPI operation, controller call and repository call. Labels come from
the API summary or client method. Check the pinned snippets before using
these candidates to draft business rules. Method names alone cannot prove
runtime routing, authorization, transaction outcomes or business intent.

This covers the [Angular and OpenAPI subset](#match-write-routes), direct relative service
imports with field injection, and Java controllers calling a service with
one matching implementation and a save or delete call. Component and Java
scans each allow up to 1,000 files under `src/app` and `src/main/java`
respectively, with the same Git read limits as route matching. Unsupported
steps can be absent. Read flows, background jobs and other frameworks are outside
this view. Dashboard reports include source lines in `runs/.jobs` and are
unavailable in restricted mode. Treat these local files as private.

### Match a reviewed diff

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
The declaration can include annotations, the signature and comments. Use
this shortcut to find code. Verify the behavior separately. New discovery
reports reuse the Java index at the default analysis level. Older reports,
unresolved calls and overlapping or nested methods may lack ranges. Exact
line matches remain available. Running discovery again creates a separate
report. Reports with different digests still conflict in automatic comparisons.

Choose **Show added lines** beside a Java range to see the change alongside
the cited call, in a single review or a pair. For example, the call might
save a pet while the new line sets the response's Location header. The
dashboard reads that range from the saved patch, even after checkout cleanup.
It checks the review and report again before showing the code.

The preview supports ordinary unquoted Java paths and up to 40 lines with
16 KiB of encoded line data. If the range is too large, ambiguous or
unavailable, use the file and line numbers in the pinned diff. If the review
has changed, reload and compare again.

To inspect a client and API change together, select the first review, then
use **Include the other repository (optional)** and **Compare added lines**.
Each review must match its own repository and the corresponding commit in
the open discovery report. The dashboard checks both saved reviews again
before showing the results. Expand **Reviewed revisions** to check the bases.

Look first at writes with cited lines in both diffs. The next group pairs a
client line with an addition elsewhere in a cited Java method. Open a write
to compare the evidence, then check the outgoing request and the response
the client receives. A match on only one side or no match can reflect missing
evidence. This view cannot establish that two changes belong to one ticket
or that the two revisions work together.

### Read a flow brief and check response handling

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

### Inspect form rules and dates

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

### Check a saved value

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

After testing a write, expand **Compare a field after a manual test**.
Use disposable test data. Enter the expected value, what was sent and what
you read back in the same format. Confirm the record and completion before
comparing the readback. HTTP status alone cannot prove persistence. Only
exact single-line text is compared. Missing values remain unknown. ARW
keeps these inputs in the open panel and excludes them from copied briefs,
saved reports and review decisions. Closing the check or changing filters
clears them.

### Compare saved flow reports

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

## Check a bulk action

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

## Compare a client and server before release

In **Review inbox → E2E review**, choose two completed reviews from different
repositories (PR, local branch or commit range). **Load revisions** checks
the saved review bindings and shows the base and new commit on each side.
The base may be a merge base. Confirm it is the version you want to test.
A branch moving later does not update a saved review.

### Check a shared requirement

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

### Match write routes

**Angular writes and OpenAPI** is optional. [Install the route parsers](#install-the-route-parsers)
and restart the dashboard.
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

### Compare field lengths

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

### Record test observations

Use **Copy four rows** to prepare a spreadsheet for one scenario. Keep the
repository IDs and full SHAs. Paste tab-separated rows without a header,
one PBI per comparison, up to 1,000 rows and 1 million characters.

| Columns | Values |
| --- | --- |
| 1–2 | PBI and scenario ID. Use a separate scenario for each test case. |
| 3–6 | Client repo, client SHA, server repo, server SHA. |
| 7–8 | Request and response summaries, e.g. POST /orders and 202 PENDING. |
| 9–11 | Expected user-visible result, observed result and test evidence ID. |

**Compare outcomes** uses exact text equality for the expected and observed results.
Enter only sanitized summaries. Omit missing combinations. Duplicate and
conflicting records stay unresolved. Check both mixed versions during a
rolling deployment. A mismatch on both base and new pairs may have different
causes. The comparison stays in this tab. ARW checks review artifacts but
cannot authenticate pasted test results, run the application or approve
a release from this screen.

With a shared SPEC, **Compare outcomes** lets you manually link one criterion
per unique observation. Different version pairs may need different outcomes.
Only criteria whose **Then** text exactly equals **Expected** are offered. Verify
Given and When yourself. Missing or duplicate observations cannot be linked.
Use **Copy linked observations** before editing, reloading or comparing again.
The JSON includes all supplied rows, including unlinked ones. Keep it private.
Paste it into Test observations with the original SPEC and reviews to restore
the links. A checksum detects changes to the rows, links, SPEC version or
review snapshots. Anyone can recompute it. It provides no proof of execution.
Plain tab-separated input always starts unlinked.
