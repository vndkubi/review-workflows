# Prepare a standard pull request review

[Map the repository](setup.md#map-the-repository-before-your-first-pr), then choose a PR in **New review**. For a single local decision see [Reviewer mode](reviewer-implementation.md).

## Before starting a large PR

For one PR in **New review**, choose **Check PR size**. For a standard batch,
enter up to 20 distinct PR numbers and choose **Check sizes for … PRs**.
ARW reads one PR at a time in selection order without calling a model.
**Stop checking** keeps completed rows. **Retry missing sizes** checks only
failed or unfinished rows. Changing the selection clears the snapshots.
Totals include successful rows only and count overlapping files and lines
again for each PR. A failed size check leaves the selection unchanged.

Look for a saved standard review alongside GitHub's file and line counts. It shows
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

## Inspect a running review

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

[Run a standard review](review.md#review-a-github-pr) · [Read the report](review.md#read-the-result-before-publishing)
