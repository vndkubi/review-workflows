# Developer guide

Use this page when changing ARW itself. For reviewing another checkout,
choose a [user workflow](README.md#choose-a-workflow). For a design
question, start with the [system map](architecture.md#system-map)
or [workflow comparison](workflow-architecture.md).

## Get a working baseline

Use the [supported Node versions](setup.md#choose-an-installer) and Git.
Fixture tests create commits. Check the Git identity available to your
process and use synthetic repositories. The core CLI and dashboard need
no npm install or front-end build.

```bash
node --version
git --version
node src/lib/node-support.js
node src/cli/arw.js --help
node scripts/test.js test/docs.test.js test/ai-setup-doc.test.js test/p3c-onboarding.test.js
```

The [Node version check](../src/lib/node-support.js) exits 0 for a supported
stable release and 1 otherwise. Compare [package engines](../package.json)
and the [CI matrix](../.github/workflows/test.yml) before changing support.
Record the checkout SHA, OS, Node version, missing tools and any skips.

## Find the owner of a behavior

| Change | Start reading | Focused test or check |
| --- | --- | --- |
| Command syntax or startup | [CLI dispatch](../src/cli/arw.js), [repository dispatch](../src/cli/repository.js) | [Help](../test/cli-help.test.js), [offline isolation](../test/p3c-offline-check.test.js) |
| Snapshot or scope | [Local snapshot](../src/lib/local-review.js), [whole-tree planning](../src/lib/repository-source.js) | [Local modes](../test/local-review.test.js), [repository CLI](../test/repository-cli.test.js) |
| Ticket precedence and rules | [Intent](../src/lib/pr-intent.js), [SPEC](../src/lib/spec.js) | [Ticket selection](../test/pr-intent.test.js), [freshness](../test/spec-freshness-and-handoff.test.js) |
| Prompt or output field | [Schema](../config/schemas/review.schema.json), [prompts](../src/lib/prompts.js), [validator](../src/lib/validate.js) | [Quote checks](../test/validate-quote.test.js), [packet completion](../test/packet-completion.test.js) |
| Execution status or coverage | [Driver](../src/lib/driver.js), [outcome](../src/lib/outcome.js), [report](../src/lib/report.js) | [End-to-end fixture](../test/e2e.test.js), [summary](../test/reviewer-summary.test.js) |
| Decisions and publication | [Gates](../src/lib/runs.js), [session proof](../src/lib/reviewer-proof.js), [publisher](../src/lib/publish.js) | [Invalid decisions](../test/gate-invalid.test.js), [session boundaries](../test/reviewer-session.test.js) |
| Runtime setting or provider | [Settings registry](../src/lib/settings.js), [executor](../src/lib/executor.js) | [Settings](../test/settings.test.js), [BYOK](../test/byok.test.js), [Copilot](../test/copilot.test.js) |
| Dashboard or background job | [Routes](../src/web/server.js), [queue](../src/web/jobs.js), [browser client](../src/web/public/app.js) | [Server tests](../test/web.test.js), [DOM fixtures](../test/web-dom.test.js) and a browser check |

Use the [impact script](../scripts/dev-impact.js) before editing shared
runtime code. With no arguments it inspects changed and new files.

```bash
node scripts/dev-impact.js src/lib/validate.js docs/architecture.md
```

The validator contributes to the frozen tool digest. An edit to the
architecture guide does not. The script follows static imports and some
file references. A missing edge in the output cannot rule out a dynamic
call or a browser dependency.

## Make one change safely

1. **Capture the failure.** Reduce it to a synthetic example. Add a failing
   test and a nearby case that must remain valid. [Test helpers](../test/helpers.js)
   provide temporary Git repositories and a scripted executor.
2. **Check the contract.** Read the [runtime notes](../src/lib/AGENTS.md)
   or [dashboard notes](../src/web/AGENTS.md). Compare the parent and
   candidate using the same fixture. Work in another checkout while a
   live review depends on the current runtime.
3. **Update consumers.** A response field can affect its schema, prompt,
   validator, [scripted replies](../test/fixtures/fake-review-executor.js),
   renderer and dashboard. A setting needs a registry entry, validation,
   defaults and a user-facing explanation. Use the [maintainer workflows](skill-candidates.md)
   to find the appropriate checklist.
4. **Verify before sharing.** Run the focused files, then the offline suite.
   For a UI change, exercise the affected route and check narrow and wide
   layouts. For model quality claims, use an independently labeled
   [evaluation](evaluation.md). Do not infer recall from fixture success.

### Example change to evidence validation

Suppose a quote occurs twice and has no usable line range. The validator
must reject the ambiguous location. A unique quote whose recorded line
moved is a separate control. The existing test exercises both cases.

```bash
node scripts/test.js test/validate-quote.test.js test/authority-quote.test.js
node scripts/test.js test/packet-completion.test.js test/gate-invalid.test.js
```

If the quote becomes valid, check the rest of the packet and the original
claim. Changing a validator can invalidate frozen contexts. Explain the
refresh requirement and preserve old evidence.

## Isolate local state

Run a separate process from the ARW checkout. This PowerShell example
creates a new directory under the system temp folder. It points the
dashboard at fresh paths, so it will not display your usual reviews.
Use an available loopback port. Close the shell after stopping the server.

```powershell
$lab = New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString('N')))
$env:ARW_RUNS_DIR = Join-Path $lab.FullName 'runs'
$env:ARW_WT_DIR = Join-Path $lab.FullName 'wt'
$env:ARW_ENV_FILE = Join-Path $lab.FullName 'settings.env'
$env:ARW_REPOS_FILE = Join-Path $lab.FullName 'repos.json'
$env:ARW_MCP_CONFIG = Join-Path $lab.FullName 'mcp.json'
$env:ARW_PROJECTS_DIR = Join-Path $lab.FullName 'projects'
node src/cli/arw.js ui --port 8787 --no-open
```

Set these paths **before** loading the application. [Run storage](../src/lib/runs.js)
reads the runs root at module load. These paths only redirect local files.
The process can still inherit credentials and contact external services.
Use `node src/cli/arw.js demo` for a read-only sample. Never exercise writes
against a real review while testing the UI.

## Check a change before delivery

| Check | What it can establish |
| --- | --- |
| `node scripts/test.js test/docs.test.js` | Selected README claims and the first Quickstart block match CLI help. Check links and actual arguments separately. |
| `npm run test:fast` | A selected offline subset defined by [the runner](../scripts/test.js). Some defaults are overridden for fixtures. |
| `npm test` | The full offline suite. Inspect failures and skipped tools. The [pre-push hook](../.githooks/pre-push) runs this suite. |
| `git diff --check` and `git diff --cached` | Whitespace problems in tracked edits and the content staged for commit. Check untracked files separately. |

For changes to project skills or agent definitions, edit the canonical
`.agents/` sources and run `node scripts/ai-sync.js`. Verify generated
copies with `node scripts/test.js test/ai-config.test.js`. Review the
[working agreement](../AGENTS.md) and [private paths](hooks.md) before staging.

If a check fails, record the failing command, environment and first
actionable error. On Windows, check which Bash and JDK the test process
resolves. A broken launcher can fail before a script is parsed. Rerun
the same check with the intended tool and report the difference.

Keep the test process's temporary directory outside Git checkouts. Two
[settings tests](../test/settings.test.js) need a directory that Git cannot
resolve to a repository. If they report a missing exception, check the
location before changing the validator.

```bash
node -p "require('node:os').tmpdir()"
```

Run `git -C "<printed directory>" rev-parse --show-toplevel` with the
reported path. If it finds a parent checkout, use a fresh temporary
directory outside that tree for the test process and rerun the same tests.

[Contributing](../CONTRIBUTING.md) · [Documentation](README.md) · [Studies and evidence](studies.md)
