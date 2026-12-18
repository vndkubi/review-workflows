# What the November review study taught us

This is a retrospective on the November 23–24, 2026 study at `d71e452`.
The [original research notes in Vietnamese](https://github.com/vndkubi/review-workflows/blob/32af87c94285084b6e1867ac2e09fee3a918f5ef/docs/review-improvement-plan.md)
preserve the full tables, proposed workflows and references. Some of those
proposals never shipped. For current commands, see [Evaluation](evaluation.md).

## Why the score changed across repeats

Run `20261123-230429Z-repeat3b-luna-multi` used six cases, 27 expected
labels, medium effort and three repeats. It recorded 500 calls. The same
configuration produced different match counts.

| Repeat | Matched labels | Share |
| --- | ---: | ---: |
| 1 | 10 of 27 | 37.0% |
| 2 | 15 of 27 | 55.6% |
| 3 | 11 of 27 | 40.7% |

The mean was 44.4%. Across all three repeats, 15 distinct labels matched
at least once. An earlier single-run result of 51.9% falls inside the
observed range. These runs cannot establish a gain.

The scorer introduced another source of uncertainty. In one Appsmith
case, several changed hunks described the same underlying fix. A finding
could overlap those lines without identifying the cause. In the Sentry
sample, a finding about zero timestamps missed a literal keyword match
even though it described the expected behavior.

## How to investigate a change today

1. Find the source of the expected rule. With an approved ticket, quote
   the relevant criterion. Without one, record the assumption and check
   whether the PR description supports it. Existing code shows what used
   to happen. It cannot settle a disputed requirement.
2. Trace an input across the changed method and a caller. Record what
   the caller would observe before and after the change. For a cross-repo
   contract, identify the client revision or leave the dependency open.
3. Test a boundary case on paper. For “greater than 100”, compare 99,
   100 and 101. Look for a guard that prevents the proposed trigger.
4. Group findings by cause before counting them. Keep the original
   label matches so the difference remains visible.
5. Separate execution failures, scoring errors and genuine misses.
   A missing packet needs a different investigation from a finding
   withdrawn during rebuttal.

The earlier plan explored a knowledge bank, additional execution
environments and a shared business index. Treat those as design history.
Use [current project policy](configuration.md),
[caller analysis](flow-impact-explorer.md) and the
[offline audit](review-quality.md) for supported workflows.

[Documentation index](README.md)
