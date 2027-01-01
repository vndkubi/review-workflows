# Keep code excerpts after a PR review

Use `archive` to save the lines cited in a [standard PR review](review.md)
before releasing its detached worktree. **Applying the archive removes that
worktree.** Keep the checkout if you need to revalidate the review or read
code outside the saved ranges.

## Preview the scope

Choose one completed, unrestricted PR with an ARW-managed detached worktree.
A PR can have no findings and still have code cited under **Coverage → Spec**.

Run from the ARW checkout. In the commands below, `arw` stands for
`node src/cli/arw.js`. Replace `owner/name` and `123` with the repository
and PR number. Both previews leave the worktree in place.

| Keep code cited by | Preview |
|---|---|
| Findings | `arw archive owner/name 123` |
| Findings and SPEC answers | `arw archive owner/name 123 --include-spec` |

Confirm the path in `worktree`, then compare `worktreeBytes` and
`archiveBytes`. Check that `applied` is `false`. With `--include-spec`, `citations`
counts all selected code references and `specCitations` counts the ones
from SPEC answers. Overlapping ranges share storage within a file and
revision. The original input quotes stay in the review.

## Save excerpts and release the worktree

Stop editing the worktree. To proceed, repeat the same command with
`--apply`. For example, to keep both sets of excerpts, run the following command.

```bash
node src/cli/arw.js archive owner/name 123 --include-spec --apply
```

Apply saves compressed source excerpts under the current review revision,
checks them, then asks Git to remove only that worktree. Changed, untracked
or ignored files, a busy run or an unverifiable citation stop the operation.

## Verify what remains

After a successful apply, check for `"applied": true` in the result. Open a
citation in the dashboard. Look for **Archived excerpt**. These local copies
include up to eight surrounding lines on each side and may contain private
code. Protect them like the rest of the run. The checksum detects accidental
changes and does not authenticate the author.

## When to keep the checkout

If the SPEC has no code citations or ARW cannot match an answer to the
reviewed items and packets, `--include-spec` stops and keeps the worktree.
Older archives can only show ranges they already saved. This command
cannot recover an excerpt after its worktree is gone.

Only code from the primary repository is supported. Related-repository
citations, reviewer sessions and local diffs are unsupported. Other lines
and operations such as revalidation still require a checkout. The command
keeps decisions and attempts unchanged. Ordinary `clean` does not create
an archive.

[Documentation](README.md) · [Finding evidence](behavioral-impact.md) · [Review workflow](review.md)
