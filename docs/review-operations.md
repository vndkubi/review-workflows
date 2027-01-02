# Operate standard reviews over time

For a manually chosen PR, [start a single review](review.md#review-a-github-pr) and leave Watch off. For ongoing operations, choose [notifications](#watch-repositories-and-send-notifications), [submitted feedback](#learn-from-submitted-reviews) or [cost analysis](#tokens-per-completed-review).

## Check the caller index before interpreting an empty list

Open **Code & Impact → Impact**. When the saved index records skipped files,
check the file limit, size and read failures. Inspect callers in the affected
areas at the reviewed revision. The first five path groups refer to the main
repository. The snapshot counts files by group and does not identify each file.
Older or inconsistent snapshots may lack a breakdown. An absent warning does
not establish full caller coverage. Check depth and binding gaps separately.

### Distinguish graph limits from review answers

An edge beyond the per-level limit is absent from graph traversal. A large review
can retain direct callers separately, including when the declaration search was
limited. Expand the retained checks or the checks without a unique match to see
unit answers and evidence. Assigned checks come from the saved validation matrix.
An inconclusive answer counts as answered but leaves the question open. A caller
may have multiple checks. Subtracting checks from omitted edges cannot tell you
how many distinct callers went unreviewed.

## Read API requirements and source declarations together

Each comparison below works independently. If you ran both for the same configured
repository and the same baseline and current commits, open either completed job.
Use **Also show saved** to choose the other report by file or source folder and time.
ARW rechecks the saved reports. Selecting **This report only** restores the original view.
No new review or discovery job is needed.

Search by field, route or handler. **Both sources** groups changes with the same
HTTP verb, path and handler or operation ID when unambiguous in the displayed data.
Named parameters such as `:id` and `{id}` can match. Confirm the API version,
prefix and source folder before relying on the association. Unchanged operations
are outside this comparison. A single-source row does not prove the other source
is missing or out of date.

Keep the counts separate. OpenAPI reports describe explicit requirements.
NestJS reports describe declared names. Neither proves what an older client
will experience at runtime.

## Compare NestJS inputs without OpenAPI

In **Business discovery → Compare NestJS inputs without OpenAPI**, choose one configured
repository, two local commits and a source folder such as `server/src`. Use the same
folder in both revisions. Install optional parsers with
`npm ci --ignore-scripts --prefix tools/route-parsers` in ARW. Restricted mode disables discovery.

Open a changed handler to see the new and removed field names with their DTO line numbers.
Check the controller and DTO at the pinned commits. Try an older payload in a test environment
before deciding whether a client needs an update. A name change alone cannot establish a
rename, required field, validation failure or runtime incompatibility.

The job reads committed `controllers/**/*.controller.ts` and `dtos/**/*.dto.ts` files.
It pairs literal POST, PUT, PATCH and DELETE routes with the same method name and one
direct `@Body()` parameter. It assumes `src/dtos/` points inside your selected folder.
Direct relative imports into that DTO directory also work. Supported inputs are named
class exports with direct properties and literal objects passed to Immich's
`@immich/nestjs-standard-schema/zod` createZodDto. It never loads the project's packages.

**Not compared** counts individual declarations on each side, including overlapping
routes, unresolved DTOs and unmatched handlers. Custom decorators, namespace imports,
other layouts and runtime routing may escape detection. Local job reports retain field
names and locations. Each revision allows 512 files, 512 KiB each, 8 MiB total and
1,000 candidate handlers. Parsing has a 20 second limit. Narrow the selected folder
if necessary. Keep both subdirectories in scope.

## Compare required request fields without client code

In **Business discovery**, expand **Compare required JSON fields across revisions**. Choose a configured local repository, the same OpenAPI 3.0 or 3.1 JSON path at both commits, and a baseline and current ref. Install the optional route parsers with `npm ci --ignore-scripts --prefix tools/route-parsers`. The job reads Git locally and stores field names, locations and gaps. Restricted mode disables discovery.

Search for a field or operation. Expand a result to distinguish a newly required property, one still declared outside the required list, and one no longer directly declared. The request body itself can become optional while fields remain required if a body is supplied. Check both commits and test an old request against the new server before drawing compatibility conclusions.

The comparison matches identical HTTP methods, paths and unique operation IDs on POST, PUT, PATCH and DELETE. It reads top-level required lists on direct JSON objects and single local schema references. Check **Not compared** for unmatched routes, missing bodies, unsupported references and composed schemas. Read-only semantics, nested validation, other media types and actual server behavior remain outside scope. Duplicate JSON keys, path references or input limits can stop the job. Limits are 4 MiB and 2,000 selected operations per file, 10,000 changed fields and 20 seconds of parsing.

Without an OpenAPI file, use PR or local review and inspect client calls, handlers, DTOs and tests directly. This comparison requires the two JSON snapshots.

## Find web and mobile clients for an API

In **Business discovery**, open **Find web and mobile clients for an API** to plan which clients to retest. Install optional parsers once from the ARW checkout with `npm ci --ignore-scripts --prefix tools/route-parsers`. The dashboard reads Git objects locally without running the selected projects or calling a model. Unavailable in restricted mode.

1. Under **Clients to check**, keep **Web and mobile** or select **Web only** or **Mobile only**. Choose a repository and revision for the server and each selected client. A monorepo can supply all roles. Uncommitted changes are excluded. Each ref is resolved when the job is queued.
2. Enter paths relative to the corresponding Git root. For example, select a TypeScript file that imports named SDK functions from `@shop/client` and a Dart file that imports `package:shop/api.dart`. Copy the exact module names without quotes. If applicable, also enter the module exporting `asMutation`.
3. Select a NestJS controller and an OpenAPI 3 JSON file from the server revision. Enter a path group such as `/orders`. For a controller using `RouteKey`, include the exported enum file and the literal module name used to import it.
4. Open an operation to see line numbers. Compare the requests and responses at those sites. Check the pinned revisions before acting. Jobs retain selections and source locations locally.
5. If the server contract changed, use **Show saved request changes** to pick a baseline. The saved OpenAPI comparison must use the same server repository, current commit and file. Search for a changed field and open the operation to compare required lists alongside client calls. For example, check whether an older app sends a newly required field before rolling out the server. A match requires an unambiguous method and path, matching operation ID and a server handler. Check the actual payload separately. Unmatched changes and gaps still need review in the original report.

The report lists POST, PUT, PATCH and DELETE operations, including queries using POST. It looks for a unique operation ID, direct SDK calls or mutation wrappers, a matching Dart tag with a constructor-initialized private final API field, and a matching method name, verb and path on the server. These are static candidates. Verify SDK versions, actual routing, UI behavior and persistence separately. Missing links can reflect aliases, other files, syntax errors or unsupported wrappers. A gap does not rule out impact.

Use regular UTF-8 files up to 512 KiB each (4 MiB for the JSON file), at most 200 operations in the path group and 100 matching sites per client per operation. Parsing stops after 20 seconds. If the job fails, check paths, optional packages, duplicate JSON keys and unsupported path references.

### Find other call sites

Open an operation with a unique ID in a saved client report. Expand **Find other call sites**, select a client and enter a folder such as `web/src/lib`. **Search folder** checks that client's pinned Git revision and SDK against the same server OpenAPI operation. ARW reads Git objects without running project code.

The job checks regular UTF-8 files ending in `.ts` or `.dart` below the folder. Keep paths within 240 characters using ASCII letters, digits, dots, underscores, slashes and hyphens. Narrow the folder if paths are unsupported or the search exceeds 512 files, 512 KiB per file, 8 MiB total, 100 sites or 20 seconds of parsing. A failed search supplies no partial results.

Check each suggested file and any inferred `asMutation` import. Select **Check this file with the server** to create a separate report with just that client. Missing suggestions do not rule out aliases, wrappers, other languages or calls outside the folder. If the original file no longer exists, start from a report that pinned the desired revision and a supported file in the same API group.

### Compare client references before a release

A client marked **not checked** was outside the selected scope. ARW did not read a source file for that role. A missing reference on a selected client means the parser could not establish a link in that file. Compare reports with the same client selection. To add another client, start a new discovery.

Open a completed client report and expand **Check other revisions with these files**. Replace only the web, mobile or server revisions you want to test. For example, keep both client commits fixed while checking the next server branch. **Run and compare** queues local discovery and uses the starting report as the baseline. If a file moved, start a new discovery with the correct paths.

To compare without running another job, choose a **Saved baseline** in the current report. Only completed reports with the same repositories, paths, path group and imports are eligible. Check **Compare pinned revisions** for the exact commit on each side.

Rows match by HTTP method and exact path. Expand a difference to inspect the operation IDs and source lines. A change from four mobile references to one can mean three callers moved, or several calls were combined. Check the code before changing test scope. Line shifts alone are ignored. Equal counts cannot establish API compatibility or identical behavior.

## Watch repositories and send notifications

Automatic intake is opt-in. It can start billable model work on new commits.
Tick **Watch** for a repository in Settings (or set `"watch": true` in `config/repos.json`) and turn
`ARW_WATCH` on. The dashboard polls GitHub every `ARW_WATCH_INTERVAL` seconds (default 300) and queues a
review for every new PR and every new push (reviews of new pushes are incremental). Drafts (unless
`"watch_drafts": true`) and PRs labelled `arw:skip` are left alone. `runs/watch/state.json` remembers what was
queued. Without the dashboard, `arw watch [--once]` does the same in a terminal or from a scheduler (cron,
Task Scheduler). A person still decides whether to create and submit a GitHub review.

When a review finishes, `ARW_SLACK_WEBHOOK` (Slack incoming webhook) and/or `ARW_NOTIFY_WEBHOOK` (JSON POST)
receive a summary: recommendation, counts and the top findings' titles, with a link if `ARW_DASHBOARD_URL` is
set. `ARW_NOTIFY_ON` = `findings` (default), `blocking` (P1/P2 or a failed review) or `all`. Webhooks must be
HTTPS (HTTP only for localhost). A failed notification is logged and never fails the review. Finding titles
leave this machine, so point them at a channel where the reviewed code may be discussed.

## Learn from submitted reviews

Run these examples separately. `feedback` reads GitHub and updates local records. `reject` records a rejection. Replace the PR number, finding ID and reason with your own decision.

```bash
node src/cli/arw.js feedback --repo your-org/payment-api --pr 123     # after you submitted the review on GitHub
node src/cli/arw.js acceptance                                        # kept / edited / dropped, by severity, label, role
node src/cli/arw.js reject --repo your-org/payment-api --pr 123 --finding B1-business-F1 --reason "inclusive by design"
node src/cli/arw.js memory
```

To remove a specific remembered rejection, review the IDs first and pass `--forget` with that ID to `memory`.

`feedback` reads the submitted review back and finds each published comment by its
`<!-- arw:finding=... -->` marker: **kept** (unchanged), **edited** (reworded, or rewritten at the same line
without the marker) or **dropped** (deleted before submitting). Dropped findings, and findings rejected in the
dashboard or with `arw reject`, go to `runs/memory/rejected.json`. Later findings in the same repository and
file that look alike are marked in the report and the dashboard. P3/P4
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

## Retrospectives and checklist mining

Inspect the proposed changes first. Only run `checklist accept` after choosing a specific proposal to add to the policy.

```bash
node src/cli/arw.js retro --since 30       # where calls and tokens go, what the validator rejects, who finds what
node src/cli/arw.js checklist propose               # checklist changes mined from kept and rejected findings
node src/cli/arw.js checklist accept add-1a2b3c4d --text "Money is rounded to the currency unit before it is stored."
```

Use `retro --since 30 --save` to save a retrospective. The `checklist accept` example writes policy. Review the proposal ID and text before applying it.

`retro` reads run directories for calls, repairs and first-try acceptance per job kind, the most common
validator rejections (receipts keep a sample of the errors), findings per reviewer with how many people kept or
dropped, budget stops and executor failures, plus rule-based suggestions that name the evidence they rest on.
One example of a repair is a shortened input ID (`"evidence"` for
`"evidence-pack"`), which the runtime now completes itself.

`checklist propose` suggests three kinds of change: **add** (the same kind of defect kept in two or more reviews
with no checklist item behind it), **avoid** (look-alike findings rejected in two or more reviews become a
"Do not report" line) and **revise** (an item whose findings are mostly rejected). Accepting writes the line
under "## Learned from reviews" with the next free `CK-<CAT>-<n>` ID. The new policy hash refreshes later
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
If jobs did not pass, expand **Unfinished jobs** to find the largest
job by token count and its first recorded error, then use **See calls** to
inspect individual attempts. A job with no recorded call may be waiting
on another job or using an earlier result.

In either group, **Highest first** defaults to total tokens. Choose
**Uncached input** to find which job read the most input outside the cache.
For each job the dashboard sums all recorded attempts, subtracts cached
input from input and divides cached input by input for the cache rate.
Jobs without a call come last in this order. Each group needs at least two
recorded jobs and complete cache counts to switch order. A missing count
leaves that job's cache unknown. Token counts alone cannot tell you the bill.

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
