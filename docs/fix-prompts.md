# Plan and verify a change to ARW

Start with a reproducible failure. The examples below are prompts for
a contributor or coding assistant. Replace the bracketed text with the
actual incident and paths. The [earlier repair backlog](https://github.com/vndkubi/review-workflows/blob/32af87c94285084b6e1867ac2e09fee3a918f5ef/docs/fix-prompts.md)
contains historical proposals, including work on components since retired.

## Establish the problem

> Check [claim] against [revision] and the relevant tests. Identify the
> first point where actual behavior differs from the expected result.
> State which part is reproduced, which is inferred and which remains
> unknown. Leave files unchanged.

If you need evidence from a real review, inspect a private copy. Build a
small synthetic fixture before writing a test. Keep raw prompts, source
quotes and ticket text out of the public repository.

## Agree on the scope

> List the files affected by [change], their consumers and the tests
> that exercise them. Identify frozen inputs and any migration required
> for old reports. Check for unrelated working-tree changes. Specify
> one acceptance test and one case that should continue to work.

For a packet field, check the schema, validator, prompts, fixture
answers and report together. For a dashboard change, check both the
server response and the page that consumes it. See the
[maintainer workflows](skill-candidates.md).

## Make the change

> Reproduce [incident] with a failing test. Save the failure output.
> Make the smallest change that addresses its cause. Run the focused
> test again, then the related suite. Preserve validation, coverage
> and human decisions. Report any skipped test and why it was skipped.

Avoid changing frozen inputs in a checkout with an active review.
Work in a separate checkout or wait for the job to finish. A runtime
change can require a new review context. Preserve the original run.

## Review the patch independently

> Read the diff and the original failure. Try to disprove the fix with
> a second input. Check partial results, stale decisions and missing
> usage where applicable. Report any change to behavior outside the
> requested scope with a file and line reference.

Run `npm test` for the offline suite. A change to model behavior needs
a separate, budgeted [evaluation](evaluation.md). Record revisions,
labels and actual usage before drawing a conclusion.

## Prepare the handoff

> Summarize the behavior now covered, the tests that ran and the
> remaining limits. List the exact files and commits proposed for
> publication. Do not send or publish anything without authorization.

See [Contributing](../CONTRIBUTING.md) for the public checkout checklist.

[Documentation index](README.md)
