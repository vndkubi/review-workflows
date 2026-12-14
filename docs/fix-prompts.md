# Prompts để sửa, xem thay đổi, rồi push

Nguồn: bản hợp nhất 9 lens (Top 10 + quick wins). Các prompt này dùng cho agent có quyền sửa file
(Claude Code / codex), chạy ở thư mục gốc repo, trên `main`.

Thứ tự chạy:

| Bước | Prompt | Đụng frozen hashes? | Ghi chú |
|---|---|---|---|
| 0 | **S0** chốt working tree hiện tại | Có | Có ~25 file đang sửa dở (`artifacts.js`, gate binding, ...): commit trước khi làm gì khác |
| 1 | **D** điền quyết định của owner | — | Bạn tự điền, dán vào mọi prompt F |
| 2 | Batch A: **F5, F6, F7, F8b** | Không | Chạy lúc nào cũng được, kể cả khi có review đang chạy |
| 3 | Batch B: **F1, F2, F3, F4, F8a, F9, F10** | Có | Chỉ khi **không** có review/eval/repro nào đang chạy. Làm liền một đợt, refresh contexts một lần ở cuối |
| 4 | **R** xem lại toàn bộ thay đổi | — | Chạy trong session mới, không phải session đã sửa |
| 5 | **M** đo trước/sau (tùy chọn) | — | Gọi model Luna, tốn quota: chỉ chạy khi bạn đồng ý |
| 6 | **P** push | — | Kiểm tra cuối rồi push `origin main` |

Mỗi prompt F chạy trong **một session riêng**, dán **C (phần chung)** + **D (quyết định)** lên đầu.

---

## C. Phần chung cho mọi prompt sửa

```text
You are fixing one item in ARW (this repository). Read AGENTS.md, src/lib/AGENTS.md (and
src/web/AGENTS.md for src/web) before editing. Follow them; they win over this prompt if they conflict.

Process (in this order, do not skip):
1. Re-verify: open the cited file:line and confirm the problem still exists in the current code. If it
   is already fixed or the claim is wrong, stop and report REFUTED with evidence. Do not "fix" it anyway.
2. Impact: run `node scripts/dev-impact.js <files you plan to touch>` (or the impact-analyst agent) and
   list the tests and modules reached, and whether frozen hashes change.
3. Failing test first: add the test named in the item, run it with
   `node scripts/test.js test/<name>.test.js`, and show that it FAILS for the right reason.
4. Smallest fix that makes it pass. No drive-by refactors, no renames, no formatting churn.
   If an existing test encodes the old behaviour, change it only as the owner decision (D) says,
   and say so in the commit body.
5. Run the full suite `npm test` and report pass/fail/skip counts. Never claim a pass you did not see.
6. Commit (do NOT push):
   - Stage by path only. Never `git add -A` / `git add .`. Never stage runs/, wt/, evals/, _study/,
     .env, config/repos.json, config/mcp.json, config/projects/, .claude/ (except .claude/skills/ and
     .claude/agents/), "Sổ tay làm việc với AI.md".
   - Subject: the behaviour now true, present tense. Body: what was seen (with evidence), what changed
     and why, `Verified: npm test (N passing, M skipped)`, `Not verified: ...`. If src/lib/**, src/cli/**,
     agents/*.md, config/policies/*.md or config/schemas/*.json changed, write
     "Frozen hashes change: older contexts need a refresh."
   - End with the Co-Authored-By trailer of the model that wrote it.
   - LF line endings only.

Hard rules: models never decide validity/status/approval; do not cap required checks; no host fallback
for impacted tests; INCONCLUSIVE/ENVIRONMENT_BLOCKED never shown as a pass; dropped work is a visible gap.
Do not call any model (no `arw review`, no `npm run doctor`, no eval runs).

Final report (Vietnamese; identifiers in English): REFUTED/FIXED, the failing test output before the fix,
files changed, `npm test` result, commit hash, risks, what is not verified.
```

## D. Quyết định của owner (điền trước khi chạy Batch B)

```text
Owner decisions (binding for this task):
- D1 test_gap/process P1/P2: [A] keep downgrade to P4 but list them in a visible "Suggestions" section of
  report and publish header | [B] keep original severity, only exclude from the verdict.   → chọn: __
- D2 host execution: [A] blocked unless ARW_ALLOW_HOST_CODE=1 | [B] allowed, but setup/dashboard asks
  once and records consent.   → chọn: __
- D3 "complete" means: [A] execution complete; show verification (unverified, cannot_determine, gaps)
  separately | [B] verification complete.   → chọn: __
- D4 AWAITING_INTENT exit code: __ (đề xuất: 3)
- D5 gate on INVALIDATED / incomplete review: [A] refuse "approved", allow "rejected" | [B] allow
  "approved" only with a non-empty note.   → chọn: __
```

---

## S0. Chốt working tree hiện tại

```text
<C>

Task: the working tree has uncommitted changes from earlier fixes (git status shows ~25 modified files
plus untracked src/lib/artifacts.js, src/lib/project-policy.js, test/project-policy.test.js, docs/).
Land them before any new fix.

1. `git status --short` and `git diff --stat`. Group the changes into coherent commits by behaviour
   (e.g. artifact/gate binding, project policy, usage-limit/test isolation, salvage, stale run.json,
   docs). For each group read the diff and say in one line what behaviour it makes true.
2. If a group looks unfinished (a TODO, a function with no caller, a test that fails), stop and report
   it instead of committing it.
3. Run `npm test` once on the whole tree first. If it fails, report which test and which group it
   belongs to; do not commit a red tree.
4. Commit group by group, staging by path. Never stage "Sổ tay làm việc với AI.md" or .claude/launch.json.
   docs/: commit only the files that are meant to be public (ask me if unsure).
5. After the last commit `git status --short` must show only the private files.
Report: the list of commits (hash, subject, files), the npm test result, anything left uncommitted and why.
```

---

## Batch A — không đụng frozen hashes

### F5. Bật git hooks và guard chống drift

```text
<C> <D>

Item: hooks exist (.githooks/pre-commit, .githooks/pre-push, scripts/hooks/guard-frozen-edit.js,
docs/hooks.md) but `git config core.hooksPath` is empty, and tool edits during runs caused full
re-reviews (trading#1: 3 contexts; code-graph#1: 49 stale packets).

Do:
- Re-verify hooksPath is empty and that the hooks are tested (test/guard.test.js, docs/hooks.md).
- Add/extend a test: guard-frozen-edit blocks an edit of src/lib/x.js while a run is active, allows it
  when none is; pre-commit refuses a staged private path (e.g. runs/a.json, .env).
- Enable: `git config core.hooksPath .githooks` (local config, not committed). Register
  guard-frozen-edit in the project's committed Claude settings only if docs/hooks.md says it is meant
  to be shared; otherwise document the one-line setup in AGENTS.md "Workflow".
- Show `git config core.hooksPath` and one blocked attempt as proof.
```

### F6. CI job cho Docker và ruff

```text
<C> <D>

Item: 6 Docker tests and 1 ruff test skip on every normal run; .github/workflows/test.yml installs
neither, so the sandbox isolation is never proven in CI.

Do:
- Add a separate job (or workflow) on ubuntu-latest, triggered nightly + workflow_dispatch + push to
  main touching src/lib/sandbox.js|repro.js|bootstrap.js|confine.js: install ruff, a JDK 17,
  set ARW_DOCKER_TESTS=1, run `npm test`.
- Make that job FAIL if any Docker or ruff test is skipped (parse `# SKIP` lines from the output).
  Add a small script for that with its own unit test.
- Do not slow down the existing main matrix.
- You cannot run GitHub Actions here: validate the YAML syntax locally and say "not verified in CI"
  in the commit body. After push, the first run is the real check.
```

### F7. Dashboard: tách "chạy xong" và "đã kiểm chứng" + DOM test

```text
<C> <D>
Also follow src/web/AGENTS.md and the dashboard-change-verify skill.

Item: home/table shows a green complete / no_blocking_findings while the review still has unverified
findings and cannot_determine items (appsmith#42411: complete + 1 cannot_determine + 4 unverified).
src/web/public/app.js prSummary (~:407) shows only v.gaps; synthesis.unverified appears only on Overview.
There is no DOM test for app.js (web.test.js only regex-reads its source).

Do (per D3):
- src/web/data.js: add `unverified`, `cannot_determine`, `gaps` counts to /api/runs rows.
- Home table + PR summary: show execution status and a separate verification badge; never green when
  any count > 0.
- Tests first: /api/runs returns the counts for a fixture run; a DOM test (jsdom if already a dep,
  otherwise a tiny DOM shim, no new heavy dependency without asking me) renders a row with unverified=4
  and asserts the warning text, and asserts model text is escaped (no XSS through h()).
- Verify in the real dashboard (`npm start`, built-in browser) on real run data, screenshot as proof.
```

### F8b. README: quickstart và câu sai

```text
<C> <D>

Item: README.md:~324 says requirement items can be edited in the dashboard, but
PUT /api/tickets/:key/requirements returns 404 (test/web.test.js:~111). There is no short quickstart;
first run takes 30-90 min.

Do:
- Re-verify the 404 and grep README for any other dashboard claim that has no route.
- Add a docs test: README must not claim an action the server has no route for (at least this one).
- Fix the sentence. Add a "Quickstart" of at most 5 commands near the top (install, setup --check,
  doctor, first review with the safe preset, open the report), each command checked to exist in
  `arw --help`.
- Do not touch src/cli here (that is F8a).
```

---

## Batch B — đụng frozen hashes (không chạy khi có run đang chạy)

### F1. Không để finding bị ẩn (withdrawn, test_gap/process)

```text
<C> <D>

Item: src/lib/publish.js:64 drops state === 'withdrawn'; with --no-repro there is no control to overrule a
red-team withdrawal, so a P1/P2 can vanish from the PR. src/lib/validate.js:~289 turns test_gap/process
P1/P2 into P4, and publish's default minSeverity P3 then omits them. test/quality-improvements.test.js:~124
currently encodes this silence.

Do (per D1):
- Tests first in test/verdict-visibility.test.js: (a) --no-repro review with a P2 withdrawn by red-team:
  report.md and the publish body both list it under "Withdrawn / not proven" with the reason;
  (b) a P2 test_gap: listed under "Suggestions (not in verdict)", not gone; (c) the publish header says how
  many findings were not posted inline and why.
- Fix in report.js / publish.js (and validate.js only if D1=B). Do not change who decides: the runtime
  still decides what is hidden; this only makes it visible.
```

### F2. Gate từ chối review không hợp lệ / chưa xong

```text
<C> <D>

Item: src/lib/runs.js:64 recordGate binds hashes from any validation; it never reads validation.status or
complete, so an INVALIDATED or incomplete review can be "approved". No test covers it.

Do (per D5):
- Tests first in test/gate-invalid.test.js: validation INVALIDATED → approve throws, gateState stays
  NOT_RECORDED; complete:false → same; drift → same; a valid EXECUTED_PASS + complete review → approve works;
  "rejected" always allowed.
- Fix in recordGate (and the error message shown by `arw gate` and the dashboard gate button; check
  src/web routes surface the error instead of a 500).
```

### F3. Worker chỉ nhận env cần thiết

```text
<C> <D>

Item: codex.js (~:195) and copilot.js (~:246) spawn workers with { ...process.env }, so JIRA_PAT,
GITHUB_TOKEN, CONFLUENCE_* etc. reach a worker that reads untrusted PR code.

Do:
- Re-verify the spawn sites, and find every other spawn of a model worker (grep spawn/execFile in src/lib).
- Tests first: a fake codex/copilot (CODEX_BIN pointing to a node script, see test/helpers.js) prints its
  env; with JIRA_PAT, GITHUB_TOKEN, GH_TOKEN, CONFLUENCE_TOKEN set in the parent, none appear.
- Fix with one shared allowlist builder (PATH, SystemRoot/ComSpec/PATHEXT on Windows, HOME/USERPROFILE,
  APPDATA/LOCALAPPDATA, TEMP/TMP, LANG/LC_*, CODEX_HOME and the codex auth it needs, proxy vars, the
  provider API key the worker actually needs). Reuse host-env.js if it already has a scrubber.
- Check on Windows that codex still starts: run the fake executor path only; do NOT run a real model.
  Write "real codex start not verified" in the commit body; I will run `npm run doctor` myself.
```

### F4. Chạy code PR trên host phải có đồng ý

```text
<C> <D>

Item: settings.js:62 ARW_REPRO=on and :68 ARW_SANDBOX=off by default, so repro runs PR code on the host
(repro.js ~:600) with no consent.

Do (per D2):
- Tests first in test/sandbox-boundary.test.js: SANDBOX=off + REPRO=on + no consent → repro is
  ENVIRONMENT_BLOCKED with a message naming the setting; no host command is started (assert via a spy or
  a marker file). With consent → runs as today. Update the existing test (~:83) that expects host
  execution, as D2 says.
- Add the setting to ENV_SETTINGS (dashboard Settings page follows), README, setup --check hint.
- Impacted tests keep never falling back to the host (unchanged).
```

### F8a. CLI: `--help` thoát 0, AWAITING_INTENT có exit code riêng

```text
<C> <D>

Item: `node src/cli/arw.js --help` prints help but exits 1 (arw.js:~818 `return cmd ? 1 : 0`).
AWAITING_INTENT returns exit 0, so scripts read it as success.

Do (per D4):
- Tests first in test/cli-help.test.js: --help, -h, help → exit 0; unknown command → exit 1 with help on
  stderr; a review that stops at AWAITING_INTENT → exit D4.
- Fix; document exit codes in README (one table: 0, 1, 2 drift, D4).
```

### F9. Eval đo được thật

```text
<C> <D>

Item: 35 cases, 95 expected, 0 not_expected → precision has no real denominator; scorecards use repeat=1;
eval.js:178 gives NO_RESULT recall 0 (counted as a miss); eval.js:~574 refuses any compare across a
tool_sha256 change, so a prompt/check change can never be measured.

Do (code only; do not run evals):
- Tests first in test/eval-honesty.test.js: NO_RESULT is excluded from recall and listed as a gap; a
  labelled not_expected finding lowers precision; compare across tool hashes with --allow-tool-diff returns
  rows plus a `tool_changed` warning (without the flag: unchanged behaviour); a decision report shows
  repeat count and per-case spread.
- Fix in eval.js / eval-stats.js. Raw-review stays without a validator; only its scoring marks quotes it
  could not check.
- Do NOT write not_expected labels for real cases yourself: list 8 candidate findings from existing runs
  that look like false positives, with evidence, for me to label.
```

### F10. Chuẩn hoá quote ở runtime để giảm repair

```text
<C> <D>

Item: 277/315 validation errors are quote errors; 86 repairs + 38 fresh calls = 47% of calls and 40% of
input. validate.js (~:199-311) canonicalizeCandidate resolves only `anchor`, not a direct quote whose
text is exact but whose line range is missing or wrong.

Do:
- Tests first in test/validate-quote.test.js: exact quote + right path + wrong/missing lines → accepted with
  corrected lines and a `canonicalized` note; quote that appears twice in the file → still rejected (repair);
  quote not in the file → rejected; whitespace-only differences → follow what the validator does today,
  do not loosen it.
- Fix in validate.js for coverage / item_verdicts / overview quotes. Bytes must still match
  `git show <sha>:<path>` or the frozen snapshot exactly; only the location is resolved.
- Count, from stored runs (read only, `arw validate` makes no model call), how many past repair errors this
  would have resolved. Report the number; that is the predicted saving.
```

---

## Sau Batch B: refresh

```text
Frozen hashes changed in Batch B. List every review under runs/ whose frozen context is now stale
(`node src/cli/arw.js status`), and tell me which ones matter. Do not refresh them: refreshing calls models.
```

---

## R. Xem lại toàn bộ thay đổi (session mới, chỉ đọc)

```text
You are reviewing, read only, the commits made on main since <BASE_SHA> (the commit before S0) in ARW.
Read AGENTS.md first. Do not edit or commit.

1. Overview: `git log --oneline <BASE_SHA>..HEAD`, `git diff --stat <BASE_SHA>..HEAD`. Map each commit to
   the plan item (S0, F1..F10) it claims; flag commits with no item and items with no commit.
2. Per commit:
   - Does the diff do what the subject says, and nothing else? Unrelated edits, debug leftovers, CRLF?
   - Is there a test that fails without the fix? Check out the parent in a scratch worktree
     (`git worktree add ../arw-r <sha>^`, short path), copy only the new test file, run it, expect FAIL;
     then remove the worktree.
   - Invariants from AGENTS.md still hold (model never decides status; quotes still byte-checked; gates
     bound to hashes; no host fallback; gaps visible). Cite file:line.
   - Commit message format: behaviour subject, Incident/Verified/Not verified, frozen-hash note when
     src/lib, src/cli, agents, config/policies or config/schemas changed, Co-Authored-By trailer.
   - Nothing private staged: `git show --name-only <sha>` vs the never-commit list.
3. Run `npm test` once on HEAD; report counts.
4. Before/after demos without model calls, with outputs:
   - `node src/cli/arw.js --help; echo $?`
   - `node src/cli/arw.js setup --check`
   - `node src/cli/arw.js validate` on one stored run (show any status change and say whether it is expected)
   - dashboard screenshot of a run with unverified findings (if F7 landed)
5. Use the claim-verifier agent on each "FIXED" claim in the commit bodies.

Output (Vietnamese): table commit | item | verdict (OK / NEEDS FIX / REVERT) | evidence | note; then a
blocking list (must fix before push) and a non-blocking list.
```

## M. Đo trước/sau bằng Luna (tùy chọn, tốn quota)

```text
Measure the effect of F10 (quote canonicalization) and F1 (visibility) with Luna re-runs, model gpt-6-luna
only, same effort as before. Ask me before the first model call and tell me the expected number of calls.

- Pick 3 PRs that had the most repairs before (e.g. code-graph#1, trading#1 and one Java PR) from runs/.
- For each: re-run the review once (`arw review --repo o/n --pr N`), then compare with the old run:
  model calls, repair calls, fresh calls, input tokens, wall time, findings (same / new / lost),
  hidden-count in the report.
- Before reading any number, check the log for a codex usage limit; a run cut by a limit is not a result.
- Report a table old vs new per PR and say clearly what one run per PR can and cannot prove.
```

---

## P. Push

```text
Prepare and push main to origin for ARW. origin is PUBLIC.

Checks, all must pass, stop at the first failure and report it:
1. `git status --short`: only private untracked files remain (Sổ tay..., .claude/launch.json, runs/ etc.).
2. `git fetch origin` and `git log --oneline origin/main..HEAD`: list what will be pushed. If origin/main
   has commits not in HEAD, stop and tell me (do not rebase or merge on your own).
3. Nothing private in any outgoing commit:
   `git log origin/main..HEAD --name-only --format=` must contain none of: runs/, wt/, evals/, _study/,
   .env, config/repos.json, config/mcp.json, config/projects/, "Sổ tay làm việc với AI.md",
   .claude/ (except .claude/skills/, .claude/agents/). Also grep the outgoing diff for tokens
   (ghp_, github_pat_, xoxb-, "PAT=", private keys) and for local paths like D:/Personal or C:/Users.
4. No CRLF in outgoing files: `git diff origin/main..HEAD --stat` then
   `git ls-files --eol | grep crlf` must be empty for changed files.
5. `git config core.hooksPath` is `.githooks` (so pre-push runs the suite). Run `npm test` anyway and
   report counts.
6. If .claude/skills or .agents changed: `node scripts/ai-sync.js` leaves no diff.

Then print: commits to push (hash + subject), files count, test result, and any warning.
Wait for me to answer "push". Then run `git push origin main` (no --force, no --no-verify) and show
the output. After the push, tell me to watch the CI run and the new Docker job.
```
