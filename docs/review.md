# Review a local change or prepare a GitHub draft

Use a standard review for a local diff or a PR you might want to publish
comments on. For one PR with a local decision, use [Reviewer mode](reviewer-implementation.md).
To inspect every eligible file at a commit, see [Repository review](repository-review.md).

[Set up your provider](setup.md) first. Review commands below use a model
and can send source and ticket text to the provider. Check [payment restrictions](payment-data.md)
where applicable. Run commands from the ARW checkout.

## Review local changes

In **New review**, choose a local directory, base branch and **Branch**, then
**Check branch size**. This reads local Git without starting a job or calling a
model. The totals cover committed changes since the merge base, including
paths excluded from review. Expand the folder list to see where lines changed
most. Renames count under their destination. A Git warning can mean some
moves counted twice. Binary files contribute no lines.

The remaining count only subtracts path exclusions and other deleted files.
It cannot predict review units, tokens or cost. The preview does not fetch
remote updates or pin a later review. Recheck after moving either branch.

For Maven projects, select **Group by Maven module** before checking size.
Expand **Changed modules by file count** to see which modules share a folder.
ARW reads literal module declarations from the root `pom.xml` down. A module
that needs a profile anywhere on that path is marked conditional. The same
module can appear twice. Deletions use the fork, other changes use the tip.
Root files and unassigned files count separately. Missing, ambiguous and
unsupported POMs leave paths unassigned. No build runs and no active profile,
runtime impact or review coverage is inferred.

Grouping uses the optional parser installed by
`npm ci --ignore-scripts --prefix tools/route-parsers`. The folder preview
still works without it. Grouping has a five-second budget and inspects up
to 50,000 changed paths. Each revision allows a 32 MiB Git tree listing,
and 4 MiB total for POM reads in batches of up to 256. A POM over 512 KiB
is unsupported. These limits apply only to the preview.

Select **Find Maven references to changed modules** to check where else a
changed module is named. Expand **Maven references** and try **Only unchanged
directories**. Each result identifies the referencing POM and opening line
of the dependency at the branch tip. Compare the named module's changes with
the caller before deciding what to test. An unchanged directory has the same
Git tree at the fork and tip. Changes outside it can still affect its build.

With both Maven options selected, choose **Locate Java imports in unchanged
directories** (JDK 11+), then **Check branch size**. Open **Java sites to
inspect** and search by type or path. Compare the declaration in a changed
file with the import and indicated line in the unchanged file. A name before
a dot can be a field. Check the actual diff and dependency version before
inferring any behavior change.

This optional lookup parses regular Git files under module `src/main/java`
at the tip. It pairs explicit imports with public top-level types in changed
files and shows one matching type position or qualifier per import. It skips
wildcards, static imports and ambiguous or unsupported syntax. It does no
build or symbol resolution. No matches cannot rule out impact. The extra
worker allows five seconds, a 32 MiB tree listing, 3,000 files, 512 KiB per
file, a 16 MiB Git batch and 1,000 results. If unavailable, use the Maven
references. These limits do not change review coverage.

If several modules changed together, select **Also check unchanged Java files
in changed directories**. For example, a module may have a new POM and an
untouched file that imports a type from another module's changed source.
The extra section counts sites, so one file may appear more than once.
It compares the importing file's path, mode and blob at the fork and tip.
The rest of its directory can differ. A qualifier needs a dot immediately
after its name on the same line in this pass. The extra worker has the same
limits and shares the overall preview deadline. If it cannot finish, inspect
the original results or retry with a narrower comparison.

Lookup follows literal, unconditional module paths from the root POM. It
matches unique group and artifact names among those modules. It checks direct
JAR dependencies with default, compile or runtime scope and no classifier.
Profiles, plugins, dependency management and transitive references are outside
this check. A missing version or property expression remains unresolved.
Different literal versions are excluded. Even identical written versions do
not prove runtime impact. No matches cannot establish safety.

This optional read has its own five-second budget, a 32 MiB recursive listing
per tree and a 4 MiB POM batch budget. If it fails, the module summary remains
available.

Suppose you have staged `fees.js`, edited a tracked `orders.js` without
staging it, and created an untracked `scratch.txt`. Choose **one** snapshot.

| What should ARW read? | Mode | Files in this example |
| --- | --- | --- |
| The next commit | `staged` | The staged version of `fees.js` |
| All pending edits to tracked files | `worktree` | `fees.js` and `orders.js` as they appear on disk |
| The commits on this branch since the merge base | `branch` | Only committed differences from the target branch |

```bash
# Replace ../shop with a checkout that has at least one commit.
node src/cli/arw.js review --local ../shop --mode staged --base HEAD
node src/cli/arw.js review --local ../shop --mode worktree --base HEAD
node src/cli/arw.js review --local ../shop --mode branch --base main
```

The first two commands compare a temporary snapshot to `HEAD`. They leave
your branch, index, stash and working files in place. ARW resolves the base
before taking the snapshot. Passing `--base HEAD` also works on repositories
without `main` or `origin/main`. For branch review, replace `main` with the
actual target branch. Using `HEAD` as the target of a branch review leaves
no commits to compare.

To inspect the scope first, run `git -C ../shop diff --cached --name-only`
for staged changes or `git -C ../shop diff HEAD --name-only` for all tracked
edits. Neither includes untracked files. For local checks without a model,
use [offline checks](offline-checks.md).

Open the report path printed by ARW under `runs/prs/local__<dir name>__<n>/`.
A repeat review of the same repository, branch and mode refreshes that run.
Local results cannot be sent to GitHub with `publish`.

## Review a GitHub PR

[Map the clone](setup.md#map-the-repository-before-your-first-pr), sign in with
`gh` and check the PR number. In the dashboard, open **New review**, leave
**Reviewer mode** off and [choose the SPEC source](pr-preparation.md#spec-selection-per-pr).
For a large diff, [check PR size](pr-preparation.md#before-starting-a-large-pr) first.

```bash
node src/cli/arw.js review --repo your-org/shop --pr 123
```

Choose the requirements **before** starting. For the command above, append
one option as appropriate.

| Your intent | Option | What ARW can use |
| --- | --- | --- |
| Follow the project settings | No extra flag | Ticket discovery and the configured PR intent policy |
| Supply an existing ticket | `--ticket ACME-7` | That ticket for this PR. Check the source and approval state. |
| Allow ticket lookup but skip deriving intent | `--no-pr-intent` | A ticket can still supply requirements. |
| Review code alone | `--code-only` | Skips ticket lookup and PR intent, including previously saved intent. Review depth is unchanged. |

Use `--code-only` only with standard PR review. Omit ticket, pasted SPEC and
formal SPEC options. For several PRs, `--pr 123,124` processes them in order.
An explicit ticket or pasted SPEC requires a single PR.

Read the printed status, recommendation and report path, normally
`runs/prs/your-org__shop__123/report.md`. If ARW stops at `AWAITING_INTENT`,
open the generated ticket named in the log. Read its formal SPEC and
resolve the decision before rerunning the same command.

## Start with a ticket (optional)

To check a change against a requirement, [supply a ticket or a file](requirements.md#start-with-a-ticket-optional).
Lightweight extraction gives you review items. A formal SPEC adds decision
tables, boundaries and a separate approval step. A diff-only review can
identify a changed comparison while the intended rule remains unknown.

## How ARW turns a ticket into checks

[Follow a rule through the SPEC](requirements.md#how-arw-turns-a-ticket-into-checks)
to see how ARW finds overlaps, missing outcomes and boundary cases. Check
the wording behind any inferred rule before treating it as a requirement.

## Read the requirements behind a PR review

Open **Summary → Expected behavior**. Follow [the original requirement and
each answer](requirements.md#read-the-requirements-behind-a-pr-review).
<a name="check-an-expectation-by-hand"></a>[Check one expectation](requirements.md#check-an-expectation-by-hand)
or <a name="plan-one-path-through-the-examples"></a>[plan a manual test](requirements.md#plan-one-path-through-the-examples).
To match real CI results, see [Maven test reports](test-results.md).

## Exit codes

For a single standard review, read the status printed alongside the code.
[Reviewer sessions](reviewer-implementation.md#read-the-report) and
[offline checks](offline-checks.md) use different codes.

| Code | Next step |
| --- | --- |
| 0 | `EXECUTED_PASS`. Read the recommendation, findings and gaps. Approval is a separate action. |
| 1 | Inspect the validation status and unfinished work. An unknown CLI command also returns 1. |
| 2 | Check for drift, invalid arguments, missing artifacts or failed preflight. Resolve the cause first. |
| 3 | `AWAITING_INTENT`. Read the derived SPEC and decide whether to confirm it. |

## Read the result before publishing

Use the [reviewer handbook](reviewer-handbook.md) to distinguish execution, recommendations and decisions.

1. Match the report's head SHA to the current PR. Read the execution status and gaps.
2. Check the trigger, cited line, caller and counter-evidence for each important finding.
3. Preview placement and overflow locally. Replace the example repository and PR.

```bash
node src/cli/arw.js publish --repo your-org/shop --pr 123 --dry-run
```

The preview writes `published.json` locally. Removing `--dry-run` sends a
**pending review** to GitHub. Only do this after deciding to share it. Open
the draft on GitHub to edit and submit it yourself.

## Dashboard and local access

Run `node src/cli/arw.js ui` and open [the dashboard](http://127.0.0.1:8787).
[Dashboard controls](dashboard.md) cover access, settings and queued jobs.

### Read a finding

Start at the cited line, then challenge the explanation with the caller's
conditions. [Review the code and draft a question](dashboard.md#read-a-finding).
<a name="read-security-coverage"></a>[Security coverage](dashboard.md#read-security-coverage)
lists assigned checks and their answers. [Save cited code](retain-evidence.md)
before removing an ARW worktree.

## Further investigation

| Question | Guide |
| --- | --- |
| <a name="how-caller-evidence-is-collected"></a><a name="structural-matches"></a>Who might call this code? | [Structural matches](caller-analysis.md#structural-matches) |
| <a name="related-repositories-and-indirect-references"></a>Which other services might depend on it? | [Related repositories](caller-analysis.md#related-repositories-and-indirect-references) |
| <a name="which-buttons-might-reach-a-change"></a>Which button could trigger it? | [UI paths](caller-analysis.md#which-buttons-might-reach-a-change) |
| <a name="java-compiler-resolution"></a>What could the compiler resolve? | [Java resolution](caller-analysis.md#java-compiler-resolution) |
| <a name="planning-and-optional-analysis"></a>Which checks ran? | [Planning, static checks and reuse](caller-analysis.md#planning-and-optional-analysis) |
| <a name="numbered-citations-and-repair-history"></a>Why did a citation need repair? | [Repair history](dashboard.md#numbered-citations-and-repair-history) |
| <a name="watch-repositories-and-send-notifications"></a>How do I control automatic reviews? | [Watch and notifications](review-operations.md#watch-repositories-and-send-notifications) |
| <a name="learn-from-submitted-reviews"></a>What happened to a submitted comment? | [Feedback](review-operations.md#learn-from-submitted-reviews) |
| <a name="retrospectives-and-checklist-mining"></a>What should the team change? | [Retrospectives](review-operations.md#retrospectives-and-checklist-mining) |
| <a name="tokens-per-completed-review"></a><a name="how-much-input-came-from-cache"></a><a name="which-jobs-used-the-tokens"></a>Which jobs consumed the budget? | [Tokens and cache](review-operations.md#tokens-per-completed-review) |

[Documentation index](README.md)
