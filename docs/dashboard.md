# Use the dashboard during a review

[Start the dashboard](#dashboard-and-local-access) · [Read a finding](#read-a-finding) · [Check security coverage](#read-security-coverage) · [Inspect repairs](#numbered-citations-and-repair-history)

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

Open **Jobs** to follow the queue and logs. The dashboard runs the same CLI
commands for review and ticket jobs. It displays findings, diffs, rebuttals
and cited lines at the reviewed commit. The available actions depend on the
workflow. For example, a standard PR supports a draft on GitHub while a
Reviewer session keeps the decision local.

Use **Settings** to change the executor, review options, ticket source or
repository list. The dashboard preserves comments in `.env` and applies
settings to new jobs. Secret fields only indicate whether a value exists.
Use `${NAME}` references in MCP headers. Running `doctor` in Diagnostics
makes a live model call and streams its output.

The dashboard binds to 127.0.0.1 only, rejects unexpected `Host`/`Origin` headers, requires a per-start token for every
write, and sends a strict CSP. There is no login, so do not expose it beyond your machine.

## Read a finding

Use the [worked example](reviewer-handbook.md#investigate-a-finding) to challenge a claim before responding.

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

## Read security coverage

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

[Standard review](review.md) · [Review analysis](review-analysis.md) · [Evidence repair](evidence-repair.md)
