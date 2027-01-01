# Agent Review Workflows (ARW)

Review a Git change or a committed repository, then inspect the evidence behind
each finding. ARW checks quoted lines against a fixed revision and records
checks it could not finish. You decide whether the reported behavior is a bug
and what to share.

[Install ARW](docs/setup.md) · [Choose a workflow](docs/README.md) · [How it works](docs/architecture.md) · [Contribute](CONTRIBUTING.md)

## Quickstart

From the ARW checkout, use Git and a supported Node.js LTS release (22, 24 or 26).
Core review has no npm dependencies. Choose **one** of these commands.
Replace `../shop` with your own Git checkout. All four work without a model account.

```bash
# Explore a sample PR in a local dashboard. Press Ctrl+C to stop.
node src/cli/arw.js demo

# Read the separate Offline checks and Model review results.
node src/cli/arw.js setup --check

# Inspect the changes you have staged in the other checkout.
node src/cli/arw.js check --offline --local ../shop --mode staged

# Preview the committed files at HEAD and the minimum number of review calls.
node src/cli/arw.js review --all-source --local ../shop --dry-run
```

If **Offline checks** says **READY**, you can use the offline check even if
**Model review** says **NOT READY**. A `PARTIAL` result means you should
inspect **Coverage gaps** before relying on the output.

**Before using a model**, [configure a provider and a budget](docs/setup.md#set-a-review-budget).
The `fast` and `thorough` presets apply to standard reviews. A review can send
source code and ticket text to your provider. For payment projects, read
[restricted mode](docs/payment-data.md) first. Keep settings, `runs/` and exports private.

### Review a GitHub pull request

[Map the clone](docs/setup.md#map-the-repository-before-your-first-pr) and sign in
with `gh`. To review one open, ready PR and keep the decision on your machine,
run the following command with your repository name and PR number.

```bash
node src/cli/arw.js review --reviewer --repo your-org/shop --pr 123
```

In the dashboard (`node src/cli/arw.js ui`, [localhost](http://127.0.0.1:8787)),
choose **New review → Reviewer mode (pilot)** and check the [session limits](docs/reviewer-implementation.md).
For a pending GitHub review, use the [standard PR workflow](docs/review.md#review-a-github-pr).

### Review an entire repository

Use the `--dry-run` command above or **Tickets, repositories & tools → Repository reviews**.
Check the revision, excluded files and estimate. Starting a [repository review](docs/repository-review.md)
sends eligible committed source to the provider. Uncommitted edits are outside its scope.

### Read the result

1. Match the commit and files to the change you intended to review.
2. Check status and gaps. Even a report with no findings may have unfinished checks.
3. Open a cited line and trace its caller. Look for a condition that would
   prevent the failure. [Use the reviewer handbook](docs/reviewer-handbook.md)
   before deciding or sharing.

## From spec text to review items

Suppose a ticket says “Waive the fee for totals above 100.” Changing `> 100`
to `>= 100` affects a customer paying exactly 100. Check whether that total
can reach the fee calculation. Without a rule, the diff shows a change but
leaves the intended threshold open. For a formal specification, you can
approve or reject the spec before using it in a review.

## Documentation

| Task | Guide |
| --- | --- |
| Check pending changes | [Offline checks](docs/offline-checks.md) · [Local model review](docs/review.md#review-local-changes) |
| <a name="before-starting-a-large-pr"></a>Plan a PR review | [Check PR size](docs/pr-preparation.md#before-starting-a-large-pr) · [Plan and cost](docs/pr-preparation.md#inspect-a-running-review) |
| <a name="spec-selection-per-pr"></a><a name="pr-derived-ticket-keys"></a>Choose business requirements | [SPEC selection and ticket keys](docs/pr-preparation.md#spec-selection-per-pr) · [Stage checks](docs/stage-check.md) |
| <a name="discover-business-flows-from-two-local-revisions"></a><a name="check-a-bulk-action"></a><a name="compare-a-client-and-server-before-release"></a>Trace a business operation | [Business discovery and client/server comparison](docs/business-discovery.md) |
| <a name="compare-a-maven-test-report-with-a-review"></a><a name="check-for-missing-tests-against-a-ci-plan"></a><a name="compare-reports-from-multiple-maven-modules"></a>Check test results | [Maven reports, CI plans and modules](docs/test-results.md) |
| <a name="keep-code-excerpts-after-a-pr-review"></a>Keep evidence after review | [Retain code excerpts](docs/retain-evidence.md) |
| <a name="payment-data-in-reviews"></a>Handle payment data | [Restricted sessions and BYOK](docs/payment-data.md) |

[All guides and studies](docs/README.md) · [Assistant setup](AI-SETUP.md) · CLI help via `node src/cli/arw.js --help`

## Development

Run `npm run test:fast` for a focused offline check or `npm test` for the
full suite. `npm run doctor` makes a live model call. The [developer guide](docs/development.md) maps each module to its tests. See [Contributing](CONTRIBUTING.md) and [study results](docs/studies.md).

[MIT license](LICENSE)
