# Opt-in Java execution review

The default review still uses the existing structural and javac indexes.
Enable the three stages in order in the host shell or the Settings page.
Turn them off in reverse order, or save all three together.

```powershell
$env:ARW_JAVA_CAPABILITIES = 'on'
$env:ARW_JAVA_SEMANTIC_GRAPH = 'on'
$env:ARW_JAVA_BUSINESS_CHECKS = 'on'
```

| Stage | Output | Limits |
| --- | --- | --- |
| Capabilities | Qualified annotations, selected method names, descriptors and module profiles in static.json under java_evidence | Uses the existing javac invocation. Without a compiler only structural analysis and descriptor hints remain. |
| Semantic graph | Calls plus candidate constructor, injection, descriptor, event and messaging links in the neighbourhood of the change | Static binding is not runtime dispatch. Candidate links do not satisfy required caller checks. |
| Business checks | Questions assigned to frozen review units by affected file | The runtime validates the existing packet. The questions cannot approve a review or produce a finding. |

The compiler reads source with annotation processors disabled. Build and XML files are
read as text from the pinned Git tree. XML hints are lexical. No build, XML entity
resolution, application startup, dependency download or container is required.
Dynamic lookups, XML override precedence, custom qualifiers, proxy behaviour,
runtime destinations and transaction outcomes still require verification.
A missing match cannot establish that a consumer or transaction does not exist.
The semantic graph expands three file hops and reports a scope gap if links remain.
A static call target line is the owner declaration. The symbol names the method.
Use a JDK compatible with the target project. Set ARW_JAVA_HOME on the host
when the project's declared Java version cannot be detected.

JV01 checks business states, JV02 transaction boundaries, JV03 affected callers,
JV04 data integrity, JV05 concurrency, JV06 error handling and JV07 contracts.
Report hints appear only when a finding cites a matching head line on a frozen
unit link. Inspect the code before accepting a candidate.

## Offline verification and paired experiments

```powershell
node scripts/test.js test/java-capabilities.test.js test/java-framework-matrix.test.js test/java-semantic.test.js test/java-business.test.js test/java-matrix.test.js
node scripts/java-review-matrix.js pilot
node scripts/java-review-matrix.js development
node scripts/java-review-matrix.js holdout
```

The matrix preflight reads the local eval corpus and does not invoke a model.
Use a local case with a real source.pr or source.pr_url and verified labels.
The following additional metadata describes a case after adjudication.
Use the same repository identifier for mirrors of one upstream project.

```json
{
  "java_eval": {
    "repository": "owner/repository",
    "family": "jakarta",
    "split": "development",
    "verified": true
  }
}
```

Keep cases and reviewer material outside version control. Allowed families
are core, javax, jakarta and spring. For each family assign three positive
and two clean PRs to development and another three positive and two clean
PRs from separate repositories to holdout. Five PRs per split per family
gives 40 unique PRs. The pilot uses one positive and one clean development
PR per family. Never promote mined guesses to verified labels automatically.

After checking available quota, append `--run` to one command at a time to run
Luna with the multi-agent configuration. Matrix budgets accept `--budget-calls`,
`--budget-hours` and `--budget-usd`. The harness checks budgets between cases.
Use pilot first, development after inspecting pilot, then holdout after freezing
the chosen settings. E0 disables all stages. E1, E2 and E3 enable the stages
cumulatively. E4 repeats the integrated configuration on holdout. The pilot
compares E0 and E3. Holdout runs E0 and E4 three times each.

Use `node src/cli/arw.js eval compare <A> <B>` on completed pairs.
For a read-only breakdown of paired outcomes by family, run
`node scripts/java-review-matrix.js holdout --baseline <A> --candidate <B>`.
Use the same phase and local case definitions as the original matrix.
The summary reports planned and completed counts, missing pairs, new misses,
bootstrap intervals, tokens per completed review and p95 wall time.
The comparison checks the two full commit IDs, patch and current labels per
repeat. Raw evals use the effective merge base. The normalized digest handles
Git index-line abbreviation widths. The frozen byte digest remains unchanged.
Archived raw patches can be reconstructed from the pinned Git commits.
Review exclusions, incomplete repeats and quota logs separately.

Inspect per-family results and the overall paired bootstrap intervals. Keep
the feature opt-in unless recall improves by at least five percentage points
with a positive lower confidence bound, adjudicated precision and required
coverage hold, there are no newly missed critical defects, no confirmed family
regression, no increase in clean alarms and all reported evidence verifies.
Use at most 15% more input tokens per completed PR and 20% more p95 wall time.
Missing labels, missing artifacts or inconclusive intervals keep the decision open.
No script changes the default or approves reviews.

## Luna pilot on 2026-12-13

The local checkout at `77c2c5c` included pending setup changes. Both cells
used the same tool digest and ran once per PR with `gpt-6-luna` at max effort.
E0 disabled all three Java features. E3 enabled all three. All eight pairs
passed the revision, patch and label checks. Each family contributed one
positive PR and one clean control.

| Measure | E0 | E3 |
| --- | ---: | ---: |
| Overall label recall | 75% | 75% |
| Core Java recall | 100% | 100% |
| Java EE legacy recall | 100% | 100% |
| Jakarta EE recall | 50% | 50% |
| Spring recall | 0% | 0% |
| Clean controls with alarms | 2/4 | 2/4 |
| Unlabelled findings | 8 | 8 |
| Mean input tokens per completed review | 1,188,151 | 1,179,496 |

Keep the features opt-in. The pilot showed no recall gain. The Jakarta
positive used approximate reference labels. Precision remains unknown
pending human adjudication. One repeat per PR cannot establish a stable
timing improvement. The separate holdout evaluation is still pending.

## Paired E3 improvement pilot

Use an isolated ARW_EVAL_DIR with exactly eight pinned, verified pilot cases.
Each must use the effective merge base. Keep the old case definitions in
a separate directory. Optional case metadata includes
`ground_truth_confidence` (`confirmed` or `approximate`) and a boolean
`fix_revision_available`. Labels can share a `root_cause_id` within one PR.
One hit covers that root, while full PR coverage still requires all labels.
Macro recall averages recall over positive PRs only.

```powershell
node scripts/java-review-matrix.js pilot-improvement
node scripts/java-review-matrix.js pilot-improvement --run
node scripts/java-pilot-report.js <E3-id> <E3plus-id> <fresh-directory-outside-the-repository>
```

Both cells run fresh on Luna at max effort. E3plus alone turns on
`ARW_JAVA_ASYNC_ORDERING` and `ARW_JAVA_REBUTTAL_FOLLOWUP`, both off by
default and dependent on Java business checks. The first provides candidate
locations in changed Java hunks. The second asks for one more investigation
of unresolved Java gates using frozen links and read-only tools. Existing
validation, retry and quota checks still apply. Older contexts need a refresh.
After a quota stop, use `pilot-improvement --resume` on the same checkout
and corpus. Completed cases stay in place.

The report writes Markdown and JSON under ARW_EVAL_DIR. Send the human
adjudicator only the local items and blank labels, keeping the run key private.
Mark each item in labels.json as `tp`, `fp` or leave it empty. Optionally put
duplicate blind IDs under one shared string in groups.json, for example
`{"B01":"same-cause","B04":"same-cause"}`. Rerun the report with the same
directory after adjudication. Do not import these labels into the recall
corpus. Missing judgements leave precision open.

The pilot targets label recall of at least 87.5%, macro recall of at least
75%, and full coverage on three positive PRs. Both recalls must improve.
Check every lost label, precision, alarms, gaps, quotes and resource limits.
The pilot is exploratory and never changes the review defaults.

### Observed E3 and E3plus results, 2026-12-13

Eight pairs finished on matching tool and corpus digests. Both cells
matched six of eight labels, three of five roots and all labels on two
of four positive PRs. Macro recall was 62.5% and two of four controls
raised alarms in both cells. The paired bootstrap recall delta was zero
in all resamples. With one repeat this says little about other PRs.

E3plus used 1,586,636 input tokens per review versus 1,376,493 for E3
(+15.27%). Nearest-rank p95 was 1,366,588 ms versus 1,032,905 ms
(+32.31%). With eight observations p95 is the maximum. Neither cost
gate passed. No unresolved rebuttal triggered the new follow-up, so its
effect remains unmeasured. One approximate label had a near match in
E3plus. It remains unconfirmed and receives no recall credit. Precision
awaits blind adjudication. Keep both switches off.

## Interpreting diagnosis

`eval diagnose` reports stored matches for withdrawals, rejected attempts and
synthesis aliases. VALIDATION_LOSS denotes a match in a rejected packet, which
can itself be inaccurate. SYNTHESIS_LOSS denotes a matching effective alias.
Multiple competing stages leave the attribution unknown. CONTEXT_MISSING,
PLAN_MISSING and SCORING_MISS describe scope or label discrepancies against
current definitions, not proven causes. The budget signal applies to a job.
Older runs without these fields still load. Preserve original scorecards
before rescoring. Blind exports include the selected commit for base and
reviewed evidence. Never use quote validity alone as a correctness label.
