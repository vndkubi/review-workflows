# Check a diff without a model

Run from the ARW checkout. Replace `../payment-api` with a local Git repository.
For a staged check, add the files in that repository to its index first.

```bash
node src/cli/arw.js check --offline --local ../payment-api --mode staged
node src/cli/arw.js check --offline --local ../payment-api --base main --mode branch --format agent-json
```

The first command checks what would go into the next commit. The second
examines the branch against `main`. Inspect the reported scope before
interpreting an empty result. The check does not contact a model or GitHub.

ARW looks for patterns such as disabled tests, removed assertions and
possible secrets. A lead tells you where to look. A test file that mentions
a changed symbol gives you a place to start reading. Neither result tells
you whether the test ran.

Exit code 3 means a partial check. Inspect the gaps before relying on
the result. A completed check can report leads and still exit 0.

For example, changing a fee comparison in a staged JavaScript file on
a machine without Semgrep produced this summary.

```text
arw check --offline (PARTIAL) · 0 actionable lead(s) · 1 coverage hint(s) · 1 gap(s) · approval: none
```

The test-impact check found no matching test. Semgrep could not run on
the changed file. Check the **Coverage gaps** section to decide whether
to install the missing tool or inspect that part of the change yourself.

## Choose an output format

| Format | Use it for |
| --- | --- |
| `summary` | Read actionable leads in a terminal. |
| `agent-json` | Parse `arw.check.v1` and inspect `test_impact.sources_without_matching_tests`. |
| `github-summary` | Read the job summary and expand **Test Coverage Hints**. |

For a blocking check, use `summary.actionable_leads_total`. The aggregate
`leads_total` includes coverage hints. Count those separately with
`summary.coverage_hints_total`.

## Run on commit

```bash
node scripts/hooks/offline-pre-commit.js --install --repo ../payment-api
```

The hook points to this ARW checkout. Keep it in place while the hook is
installed. The installer refuses to replace a user hook or a custom
`core.hooksPath`. It warns by default. Set `ARW_PRECOMMIT_STRICT=1` to
block commits with actionable leads. Coverage hints and gaps alone never
block a commit. To remove the hook, run the same command with `--uninstall`
in place of `--install`.

## Run in GitHub Actions

The [example workflow](examples/arw-offline-check.yml) checks out the tool
from the trusted base revision. It treats the proposed changes as data,
disables external linters and reports gaps in the job summary. In another
repository, set the tool checkout's `repository` to `vndkubi/review-workflows`
and pin its `ref` to a trusted ARW commit that supports this format.

[Documentation index](README.md)
