# Trace a ticket to a review decision

Use this guide to [prepare a ticket](#start-with-a-ticket-optional), [understand formal checks](#how-arw-turns-a-ticket-into-checks) or [read the answers](#read-the-requirements-behind-a-pr-review). For a PR without a ticket, [choose a source of intent](pr-preparation.md#spec-selection-per-pr).

Ticket extraction can send source text and attachments to a model. Check [provider settings](setup.md) first. [Restricted payment jobs](payment-data.md) reject images.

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

## How ARW turns a ticket into checks

For a formal SPEC the model proposes decision areas, input variables, value classes (ranges for numbers and dates,
values for enums, plus invalid and missing classes), rules with results, and verbatim quotes. The [SPEC runtime](../src/lib/spec.js) computes coverage.

- Numeric and date classes must cover their range without gaps or overlap.
- For each combination, a missing rule leaves an open question. Conflicting
  outcomes signal a contradiction. ARW groups similar gaps into patterns
  such as `member=*, total=negative`.
- A boundary matters when crossing it changes the outcome. In the fee example,
  test totals of 99, 100 and 101 around the threshold of 100.
- Up to 64 combinations, the scenario table lists every combination. Larger
  tables use pairwise coverage plus rule examples and business boundaries.
- A `CONFIRMED` rule needs a verbatim source. A quote that cannot be found
  in the ticket evidence downgrades the rule to `INFERRED`.
- Review items include rules, business boundaries, gaps and contradictions.

A PR review is graded per review item. A business reviewer gives pass, fail, not_applicable or cannot_determine
for every item, and one finding can cover several failed items. Risky rule and boundary items must be decided
before the review counts as complete. Set `ARW_AUTO_APPROVE_SPEC=1` to let a deterministic policy approve
clean specs (no gaps, contradictions or inferred rules).

### Sources and screenshots

A ticket may come from Jira REST, MCP or a file. ARW can include related
Confluence pages, plus summaries, status and descriptions of linked tickets
and the parent. `ARW_LINKED_ISSUES` defaults to 5. Each linked issue has its
own block that a reviewer can cite.

For an unrestricted job, use Jira attachments via REST or an MCP download
tool, or add `--image screen.png` to a file-based ticket command. ARW records
images and their SHA-256 values under `runs/tickets/<KEY>/attachments/`.
Codex can receive them with `--image` during requirement, audit, SPEC and
analysis jobs. A changed image reruns later stages. An integrity mismatch
prevents dispatch of that image. Confirm any text visible only in an image
at the SPEC gate because ARW cannot quote it as ticket text.

The automatic SPEC policy excludes PR-derived intent. If you see
`AWAITING_INTENT`, inspect the generated ticket key in the log, decide at its
SPEC gate and rerun the same review. An unconfirmed specification can guide
investigation, but it cannot establish what the product owner approved.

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
`--include-spec`](retain-evidence.md) while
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

[Standard review](review.md) · [Requirement traceability](assurance.md) · [Compare actual test results](test-results.md)
