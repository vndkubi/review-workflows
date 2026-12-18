# Evidence repair diagnostics

A graph reference names an item in a unit's frozen contract. The runtime also
checks whether the finding selected a source at that location and, for a
cross-service reference, covered both endpoints. Reviewers still decide
whether that evidence actually supports or challenges the claim.

## Read a repair

In **Brief & Decide** or **Findings**, expand **Compare**. Follow **Inspect
finding** to examine the code and graph. **Repair history** opens Diagnostics
/ Calls, including rejected attempts. Only hash-matched accepted packets
contribute to the final report.

- **Changes to review** identifies lost support, lost counter evidence, role
  changes, edited claims or sources, missing findings and incomplete data.
  A changed claim can justify a different set of links.
- **Unlinked candidates** means a location matched somewhere in the evidence.
  Check relevance before using it. **No matching locations** means no
  compatible candidate was found in this unit.
- **Repair details** includes corrections such as removing an unknown ID or a
  known ID without matching cited sources. Local findings may legitimately
  have no graph claim.

Each finding appears in one group. Expand it for all diagnostics. Diagnostic
counts refer to categories per finding. The count inside a category refers to
the number of affected references. A changed role counts once. The summary
shows raw support and counter list sizes separately from known IDs.

Version 2 of `evidence_integrity` adds a diagnostics array, role counts and
changes to known references. Unknown reference strings are excluded. The
legacy warning field remains a single summary. Old receipts can show a
known ID count but cannot establish prior linkage. No migration is needed.
Integrity diagnostics never change packet acceptance, severity or approval.

## Reproduce offline

Run from the repository root. The first command accepts one or more local
revision directories. Replace the example paths with copies of real revisions.

```powershell
node scripts/evidence-integrity-replay.js path/to/review/revisions/id1 path/to/review/revisions/id2
node scripts/phase4-replay.js integrity-replay
node scripts/test.js test/evidence-integrity.test.js test/evidence-replay.test.js test/evidence-repair.test.js
```

The first command prints a JSON scorecard. It compares the last rejected
draft with the accepted packet, reports earlier transitions separately and
checks the accepted packet hash. It does not revalidate the checkout or
authenticate historic drafts. Check logs for provider limits before interpreting
model behavior. A missing denominator yields a null rate. Changed claims or
sources, missing findings and unknown comparisons are excluded from retention
rates and should be inspected separately. Never commit run data or scorecards.

The second command requires the five local pilot profiles named in the script.
It checks canonical ID round trips, validator results and protected patch
merges. It writes under `_study/integrity-replay/`. Use a new output name to
retain a previous experiment. The isolation table uses the same rejected draft.

| Arm | Context | Evidence |
| --- | --- | --- |
| A | Reconstructed full repair using the first prompt and repair instructions | Canonical IDs |
| B | Saved targeted repair with full context | Canonical IDs |
| C | Same targeted repair with a compact graph | Canonical IDs |
| D | Affected findings and candidate references, with full-context fallback | Canonical IDs |

Only B is an observed repair prompt. The matrix also compares unit-local
`@0`, `@1` aliases with canonical IDs. Converted answers test mapping and
cannot measure what a model would generate.

## Experiment decisions

Keep the defaults unchanged. Compare one variable at a time on identical
PR revisions, required checks, model, effort, retry budgets and frozen inputs.
Record cached and uncached input, output, retries, tool calls, wall time,
failures and coverage. Alternate run order. Keep ticket and diff-only cohorts
separate. Label changed links and expected findings without revealing the arm.

1. **B5** Compare targeted versus full repair, then graph formatting, then
   isolation. Require at least 30% fewer eligible prompt bytes and 20% fewer
   retry input tokens with no drop in recovery or loss of protected fields.
2. **B4** Compare `ARW_EVIDENCE_REFS=id` and `index` with compaction and
   targeted evidence repair off. Require exact canonical round trips, at
   least 50% fewer invalid IDs per finding and 15% less retry input.
3. **B6** Observe full repairs first. Require two independently confirmed
   losses of linked evidence or one lost counter reference affecting a
   decision before trying preservation hints. Only consider enforcement
   for unchanged claims and sources. Never restore a reference automatically
   or extend the retry budget.

Stop on lost expected findings, worse semantic precision, lost linked counter
evidence or increased total tokens. Missing labels, incomplete pairs and zero
baseline errors leave the corresponding quality or reduction claims unresolved.
A live pilot needs an explicit model budget. No replay command starts one.

[Documentation index](README.md)
