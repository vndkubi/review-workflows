# PI-05 · Can the current source reader distinguish files from directories?

2026-12-26 · EXPERIMENTALLY_VERIFIED for the following contract probes only. High confidence on pinned fixtures, UNKNOWN prevalence in real findings. [Archive comparison](history.md), H3, Q25–26, O13.

## Current source, measured independently of candidate code

At da8bce5, [patch parsing](../../../src/lib/patch.js) lines 18–21 and 52–55 consumes header text and removes a leading side prefix. [Git helpers](../../../src/lib/git.js) lines 104–131 use a separate NUL-delimited changed-file list and a cold git show read. [Source binding](../../../src/lib/validate.js) lines 41–65 and validateEvidence at 824 consume the selected text. Check the [Git patch format](https://git-scm.com/docs/diff-format) and [object type interface](https://git-scm.com/docs/git-cat-file). A printable tree listing is not a source blob.

| Probe on current source | Independent control | Measured outcome |
| --- | --- | --- |
| L87 archived Git fixture, core.quotePath true, diff.noprefix false / true | Ten changed path pairs per setting from name-status -M -z | 3/10 and 1/10 exact path pairs |
| Same fixture, core.quotePath false, diff.noprefix false / true | Same inventory, four patch hashes matched historical L85 rows | 6/10 and 3/10, combined 13/40 |
| L90 object set, cold source reads, first-line code citation | Git cat-file -t and raw object or listing digests, 28/28 matched archived L89 hashes | Accepted 16/16 tree listings and 12/12 actual blob controls |

An initial comparison through decoded strings disagreed with six raw blob hashes. Comparing raw buffers resolved all six. Byte equality and decoded display are separate obligations. Only the first line was exercised for citation acceptance. No full packet, realistic incidence, user harm or new candidate effect was measured.

**Where the result can matter.** In validate.js, validatePacket starts at line 897 with schema and context checks. The finding checks at lines 1096–1116 invoke evidence-graph validation and validateEvidence on evidence and authority. Verification references also go through validateEvidence at line 1142. Thus there is a real consumer of the helper. Those surrounding conditions are why the probe alone cannot establish the final disposition. Repository review uses a [distinct evidence path](../../../src/lib/repository-evidence.js) and needs separate controls.

## Reproduction protocol

1. Use trusted ARW sources at the pinned revision. Set GIT_NO_LAZY_FETCH=1. Read L87 pair.json fixture, base and head from the [archive layout](history.md). For each setting pass per-command Git -c overrides. Read diff -M --no-color --no-ext-diff --no-textconv. Verify patch SHA-256 against the L85 row. Match each changedFiles path and old_path (defaulting to path) against parsePatch results. Do not rewrite Git configuration.
2. Resolve L90 contract.json case repositories relative to the loop folder. At each case head enumerate distinct path prefixes including the file. Read the object type independently. For trees use git show on the object expression, for blobs use git cat-file blob. Compare raw bytes by SHA-256 against pair.json for L89, repository and path. Do not execute project code.
3. Build makeSources with that checkout and head. Pass validateEvidence a code item for line 1 with the first decoded line and selected path. Count empty error lists by type. Report missing clones separately. Historical controls were L85/L89, the new probe uses the actual current checkout.

## Implications and opposing evidence

A correct internal quote should bind to the intended file, version and byte representation. A user may only encounter valid paths because other stages constrain accepted files. A directory listing accepted by this helper does **not** prove an invalid published finding. The next experiment must check reachability through a real packet, including valid negative controls and downstream diagnostics. Keep offline-check as a distinct control. It already recorded 40/40 on L87.

Proposed order is to test blob identity independently before path decoding. Do not import a cumulative patch. Include missing paths, binary and mixed data, renames, deletion, ambiguous prefixes, related-repository SHAs, warm and cold access, file-to-tree transitions and diagnostic consumers. Keep explicit unreadable states. A valid file becoming unavailable must remain visible to reviewers. Engineering cost is moderate because repair logic shares diagnostics. No model needed for the invariant. Recheck after Git, parser, materialization, cache or validator changes.
