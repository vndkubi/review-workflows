# Reviewer experience

Design targets for P04 and P05, also useful to P01 and P13. Use the [capability map](CAPABILITY_MAP.md) to check which interactions exist. E3 shows why findings and completion must remain separately visible. Whether readers conflate them is an open research question.

## First screen and progressive disclosure

| Decision question | First visible answer | Drill-down or action |
| --- | --- | --- |
| What changed? | Repository, base/head, selected mode, files and intent source | Diff, exclusions and revision history |
| What matters most? | Highest consequential trigger and unresolved blockers | Severity basis and alternatives |
| Who is affected? | Actor, consumer and observable consequence | Caller path and confidence boundary |
| Why this conclusion? | Trigger → behavior → consequence | Rule, assumptions and counterexample |
| Where is the evidence? | Source path, revision, line and evidence state | Open exact excerpt, expand context, return to same row |
| What was unchecked? | Completed/required by unit, omitted work and reason | Filter blocked, capped, stale or unsupported obligations |
| What next? | One appropriate action and why other actions are unavailable | Retry eligible step, ask owner or inspect decision |
| How can I disagree? | Visible challenge action | Attach contrary reference, record rationale and preserve original |

Order the page by scope and freshness, decision and gaps, ranked concerns, evidence detail, then diagnostic history. Preserve gaps while filtering. A count of findings cannot substitute for completed files. For example, in E3 a summary should show “7 findings · 0 of 233 files complete · timed out” together. Avoid implying that all seven are verified.

## Interaction rules

- **Hierarchy and typography.** Use a descriptive heading, readable body text and monospace for identifiers and code. Emphasize consequences before metadata. Group related evidence closely and leave more space between distinct decisions. Keep technical lines available without truncating copied text.
- **Color and access.** Pair color with text and an icon. Reserve distinct labels for verified evidence, open questions, blocked work and failed execution. Follow [WCAG 2.2](https://www.w3.org/TR/WCAG22/) for contrast, reflow, focus visibility, keyboard access and status messages. Announce meaningful changes without reading every log entry.
- **Responsive reading.** Use summary, list and detail panes where space permits. Stack them on narrow screens with a return link preserving scroll and filters. Keep horizontal scrolling local to long code. Check zoom and long translated text.
- **Keyboard.** Provide skip navigation, logical tab order, visible focus, labeled controls and keyboard equivalents. Escape closes transient detail and restores focus to its origin. Do not move focus on background refresh.
- **Large runs.** Filter by scope, severity, state and dependency. Show filtered and total counts, keep stable anchors across pages and avoid loading all evidence up front. Preserve access to off-screen matches for keyboard and assistive users.
- **Loading and errors.** Show pending stage, last successful refresh, known budget and cancellation consequences. On failure preserve selections and trustworthy partial results, explain retry scope and require a new grant when necessary. A stale snapshot needs revalidation. Never publish as a side effect of retry.
- **Empty states.** Distinguish no changes, no applicable checks, no findings after completed checks, no filter matches and no results yet. Give a specific next action for each, such as clearing filters or inspecting exclusions.

## Finding lifecycle and comparison

Keep observation, validation, dispute, human disposition and later recheck as separate events. Preserve original evidence and any corrections. Explain why related findings were grouped and let readers inspect members. Capture optional feedback with reason and source, minimize retained data and separate editorial preference from correctness labels.

Compare scope, policy, revision, attempts and completion before matching claims. Display unpaired and unresolved cases explicitly. A missing match after a timeout cannot establish a fix. For a changed revision require fresh verification. Separate local Reviewer decisions from standard pending GitHub publication.

## Evidence for design changes

| Evidence class | Collect | Can establish | Cannot establish |
| --- | --- | --- | --- |
| AI observation | Dated walkthrough with screenshots, version and task | Plausible friction | User preference or time saved |
| Automated usability check | DOM assertions, keyboard sequence, accessibility checks and viewport captures | Specific observable properties | Human comprehension or full accessibility |
| Human usability evidence | Consented task trace, answer, rationale, time and recovery | Behavior in sampled tasks and cohort | General demand or causality without controls |

For O02 compare current and proposed views in a real browser on matched snapshots. Include complete, partial, empty, error, loading, stale and large cases, wide and narrow viewports and keyboard-only use. Counterbalance order and use equivalent unseen tasks to limit learning. Ask readers to state the most consequential effect, open its proof, name a gap and choose an action. Score against independently prepared answers before soliciting preference. Record errors, backtracking, assistance, abandonment and time with [M09–M13](PRODUCT_METRICS.md). Report contrary cases and sample limits. No participant evidence was collected for this edition.
