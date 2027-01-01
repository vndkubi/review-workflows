# Check a diff without a model

Run from the ARW checkout. Replace `../shop` with your local Git repository.
These checks use local Git data and optional linters. They make no model
calls and do not contact GitHub.

## Choose the diff

**Before a commit**, stage the files in the target repository. Inspect the
index even if you have continued editing those files.

```bash
node src/cli/arw.js check --offline --local ../shop --mode staged
```

The comparison uses the index against `HEAD`, or the empty tree before the
first commit. Unstaged edits and untracked files stay out of scope.

**Before a PR**, compare the current branch with the point where it
diverged from the target branch. Replace `main` with the intended base.

```bash
node src/cli/arw.js check --offline --local ../shop --base main --mode branch --format agent-json
```

For a specific commit, add `--head <sha>` to the branch command. This selects
a commit range even if you also supply `--mode staged`. Check `repo.effective_base`,
`repo.head` and `repo.changed_files` before interpreting an empty result.

## Read the result

ARW looks for patterns such as disabled tests, removed assertions and
possible secrets. A lead tells you where to look. A test file that mentions
a changed symbol gives you a place to start reading. Neither result tells
you whether the test ran.

| Exit | What happened | Next step |
| --- | --- | --- |
| 0 | `COMPLETE` | Examine actionable leads even when the command succeeds. |
| 3 | `PARTIAL` | Inspect **Coverage gaps** and check errors. Some files may still need inspection. |
| 2 | Command error | Read stderr. Resolve index conflicts or wait for staging to finish. For a missing merge base, check the refs, shared history and checkout depth. |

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
node scripts/hooks/offline-pre-commit.js --install --repo ../shop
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
disables external linters and reports gaps in the job summary. It accepts
exit codes 0 and 3, so a green job can contain partial results. In another
repository, set the tool checkout's `repository` to `vndkubi/review-workflows`
and pin its `ref` to a trusted ARW commit that supports this format.

[Documentation index](README.md)
