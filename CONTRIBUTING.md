# Contributing to ARW

For a bug report, describe the command or dashboard action, the expected
result and what happened. Include the ARW commit, operating system and
Node.js version. A short example with invented data is more useful than
a screenshot containing a private pull request.

## Run the project locally

Use Node.js 20 or later and Git. Configure a Git author name and email
for fixture repositories. ARW has no npm dependencies. From the checkout,
run the following commands to check the environment and run a small test set.

```bash
node src/cli/arw.js setup --check
npm run test:fast
```

The offline suite uses fixtures and scripted model responses. Some Java
checks need JDK 11 or later. Tests that invoke Ruff can skip when Ruff is
missing. Report any skipped checks. Keep live model calls separate from
offline testing.

## Change one behavior

1. Reproduce the problem with a focused test under `test/`. Start with
   [test helpers](test/helpers.js) if you need a temporary Git repository.
2. Read the [runtime notes](src/lib/AGENTS.md) or
   [dashboard notes](src/web/AGENTS.md) for the area you are changing.
3. Run the focused test, then the full offline suite. For example, to
   check a documentation change, run

   ```bash
   node scripts/test.js test/docs.test.js test/ai-setup-doc.test.js test/p3c-onboarding.test.js
   npm test
   ```

4. Describe the observed failure, the change and the checks you ran.
   Identify anything still unverified. For dashboard changes, test a
   narrow viewport and a desktop layout against a disposable copy.

## Protect review data

Use synthetic fixtures in public changes. Keep `.env`, repository maps,
MCP settings, project policies, worktrees, evaluation cases, prompts,
exports and feedback on your machine. Even a report without credentials
can contain proprietary source code.

Use `git diff --cached --stat` and `git diff --cached` to check the
actual staged content. The [repository hooks](docs/hooks.md) add checks
for private paths, JavaScript syntax and tests.

## Keep results reproducible

Changing a runtime file, schema, agent charter or policy can invalidate
frozen contexts. Wait for an active review to finish or work in another
checkout. Explain when old runs need a refresh. Preserve original evidence
when reproducing a failure.

For model changes, distinguish a passing fixture from a measured change
in review quality. See [Evaluation](docs/evaluation.md) for paired cases,
controls and usage reporting. The [working agreement](AGENTS.md) describes
maintainer conventions and generated files.
