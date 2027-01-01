# Set up ARW with a coding assistant

If you already have a coding assistant, open this checkout and ask it to
“Read AI-SETUP.md and set up ARW on this machine.” For manual setup, use
[the installation guide](docs/setup.md).

## Start on a new machine

1. Run `git clone https://github.com/vndkubi/review-workflows.git` or download
   the ZIP from GitHub if Git is missing. Open the extracted directory.
2. For Codex, run `powershell -ExecutionPolicy Bypass -File scripts\setup.ps1 -SkipDoctor` on Windows
   or `scripts/setup.sh --skip-doctor` on macOS or Linux. Review each installation prompt.
   Use `-Byok` or `--byok` for a provider key.
3. Choose a [preset](#choose-a-preset-before-provider-settings) before configuring
   model access. Complete sign-in yourself. Use Step 3a for Codex sign-in,
   Step 3b for your own provider or [Step 3c](#step-3c-github-copilot-cli)
   for ordinary Copilot jobs. Keep credentials out of the conversation.
4. Start your assistant in this directory. With Codex, run
   `codex "Read AI-SETUP.md and set up this tool on my machine."`

## Instructions for the assistant

Ask what the user wants to run. For demo or offline checks, stop after
verifying Node.js and Git and reporting readiness. For a model review,
configure only the chosen executor. Work in the user's language.
Verify the offline test suite, explain diagnostic warnings and distinguish
local readiness from a successful model call or a completed PR review.

## Rules

- **Check before you change.** Run the check commands first and show the user what is missing. Do not
  install anything the check does not report as missing.
- **Ask before every install** (winget, brew, apt, a JDK). Name the package and why it is needed.
  Optional items stay optional: offer them, do not push them.
- **Never type passwords, tokens or API keys.** The user signs in themselves: `codex login`,
  `gh auth login`, a BYOK provider key, and any Jira/Confluence token in `.env`. You may open a file and
  point at the line to fill.
- **Do not edit** `src/`, `agents/`, `config/schemas/`, `config/policies/`: they are the trusted runtime,
  and changing them changes the frozen hashes of every review.
- **Do not commit or push.** `config/repos.json`, `.env`, `runs/`, `wt/` and `evals/` are local and
  gitignored; keep them that way.
- `npm run doctor` makes a live model request and checks configured services.
  `arw doctor --provider` adds probes per model. Explain the cost and obtain
  authorization for live calls. A full review can make many calls. Run it
  only for the change the user requests.
- Report what you ran and what it printed. Never claim a check passed unless you ran it.

## Step 1. What the machine has

Windows:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\setup.ps1 -CheckOnly
```

macOS / Linux:

```bash
scripts/setup.sh --check-only
```

If Node LTS (22, 24 or 26) is available, run `node src/cli/arw.js setup --check`.
Report **Offline checks** and **Model review** separately. The latter checks
Codex even when the user selected Copilot. Exit 1 can accompany **Offline
checks READY**. This inventory makes no model call.

| Item | Needed for |
|---|---|
| Node LTS (22, 24 or 26), git | everything |
| Codex CLI with sign-in or BYOK | Default model jobs and [restricted payment jobs](docs/payment-data.md) |
| GitHub Copilot CLI | Optional alternative for ordinary jobs when `ARW_EXECUTOR=copilot` |
| GitHub CLI, signed in | reviews of GitHub PRs (not local reviews or tickets from a file) |
| JDK 11+ (optional) | precise Java call resolution; without it a structural index is used |

## Step 2. Install what is missing

For Codex, with the user's consent, run the setup script without the check flag. It installs only what is missing,
asks before each install, and can run a live diagnostic. Skip that call until Step 6.

```powershell
powershell -ExecutionPolicy Bypass -File scripts\setup.ps1 -WithJava -SkipDoctor
```

```bash
scripts/setup.sh --with-java --skip-doctor
```

Leave out `-WithJava` / `--with-java` when the user does not review Java. Add `-Byok` / `--byok` when the
user uses codex with their own provider key (Step 3b): the script then does not offer `codex login`.

Without admin rights the script installs per user (winget with `--scope user`, or, when winget is missing
or fails, a portable Node checked against nodejs.org's SHASUMS256.txt in `%LOCALAPPDATA%\Programs\nodejs`)
and prints `admin: no (per-user installs)` at the start. For git and the GitHub CLI without winget it
prints where to get the portable versions.

Let the user complete any sign-in themselves. For Copilot, skip the
Codex installation and login prompts. Use the [Copilot guide](docs/setup.md#use-github-copilot-cli).

### Choose a preset before provider settings

For a new model setup, choose one preset with the user. If the installer
already applied it, skip this command. Preserve existing custom settings
unless the user wants to change them.

```bash
node src/cli/arw.js setup --preset thorough     # or fast
```

`fast` sets a 20-call limit and low effort for standard reviews. `thorough`
sets 120 and high effort. Reviewer sessions have
[separate limits](docs/reviewer-implementation.md#start-a-session).
Look for **Applied preset** even if the Codex readiness check exits 1.
Applying a preset overwrites `CODEX_EFFORT`, `ARW_MAX_CALLS` and
`ARW_REVIEW_MODE`. Finish provider configuration **after** this step.

## Step 3a. Codex with a subscription

The user runs `codex login` (or `codex login --device-auth` when no browser can open on this machine).
`codex login status` then succeeds, and `CODEX_MODEL` must be a model their plan offers.

## Step 3b. Codex with your own provider key (BYOK)

For a payment repository, go directly to [Payment BYOK](#payment-byok).
For ordinary jobs, the provider goes into the user's Codex config. ARW
workers load it only when requested.

1. The user adds the provider to `~/.codex/config.toml` (`%USERPROFILE%\.codex\config.toml` on Windows):

   ```toml
   model_provider = "corp"

   [model_providers.corp]
   name = "Company models"
   base_url = "https://llm.example.com/v1"
   env_key = "CORP_API_KEY"
   wire_api = "responses"
   ```

2. The user sets the key in their own environment (on Windows `setx CORP_API_KEY ...`, then a new
   terminal). Never in this repository, and never typed by you.
3. In `.env`: `CODEX_USE_USER_CONFIG=1` (required: without it workers never see the provider),
   `CODEX_MODEL=<the provider's model name>`, `CODEX_PROFILE=<name>` only if the provider sits in a
   codex profile, and `CODEX_EFFORT=managed` if the provider fixes the reasoning effort.
4. Restart ARW. At [Step 6](#step-6-verify), an authorized
   `node src/cli/arw.js doctor --provider` can suggest `.env` changes.
   Review those changes with the user. If the provider rejects structured
   output, set `CODEX_OUTPUT_SCHEMA=0`.

A plain OpenAI API key works the same way without the config file: the user runs
`printenv OPENAI_API_KEY | codex login --with-api-key` (PowerShell: `$env:OPENAI_API_KEY | codex login --with-api-key`).

### Payment BYOK

For a payment repository, use this setup instead of loading a profile. Choose
a provider approved to receive the filtered source. It must support the
streaming Responses API over HTTPS with a bearer key. Detection can miss
sensitive values. No OpenAI subscription or Codex login is required.

1. Have the user set their provider key in the host environment. Reuse an
   existing variable such as `CORP_API_KEY` (uppercase name ending in
   `_API_KEY`). Keep the key outside the repository and out of command arguments.
2. In the user's trusted Codex home (`CODEX_HOME` or `~/.codex`), create
   `arw-payment.json` containing only these two fields. Replace the example
   URL and variable name. Use the base path before `/responses`, without
   credentials, query parameters or fragments.

   ```json
   {"base_url":"https://llm.example.com/v1","env_key":"CORP_API_KEY"}
   ```

3. After applying any preset, set the following values in ARW's `.env`.
   Replace the example model with one offered by the provider.

   ```dotenv
   ARW_EXECUTOR=codex
   ARW_PAYMENT_DATA=restricted
   ARW_PAYMENT_PROVIDER=byok
   CODEX_MODEL=your-provider-model
   CODEX_EFFORT=managed
   ```

4. Restart ARW and run `node src/cli/arw.js setup --check`. This checks the
   configuration offline. The review preflight checks provider access. Refresh
   older contexts after switching providers. Invalid payment BYOK settings
   stop dispatch without falling back to a login. With `auto`, only payment
   jobs use this route. Ordinary jobs still use the setup above.

## Step 3c. GitHub Copilot CLI

For ordinary jobs, use the [Copilot setup instructions](docs/setup.md#use-github-copilot-cli).
Confirm `ARW_EXECUTOR=copilot` and a compatible model. Workers have a private
home. The user supplies `COPILOT_GITHUB_TOKEN` in their environment for
GitHub authentication. Do not ask for its value. Restricted payment jobs
require Codex. Check the selected executor's live preflight only with permission.

## Step 4. Settings

`arw setup` creates a minimal `.env` if missing. Check effective settings with
the user. If you change the preset, restore provider-specific requirements
afterward, including `CODEX_EFFORT=managed` for providers that fix effort.

- `CODEX_MODEL` defaults to `gpt-6-luna` for Codex. Verify access through the selected provider.
- `CODEX_EFFORT` controls reasoning effort. Use `managed` if the provider chooses it.
- `ARW_OUTPUT_LANGUAGE`: language of finding titles and explanations (quotes stay verbatim).
- Jira / Confluence: only if the user reviews against tickets; the user fills the tokens.

`ARW_PLAIN_REVIEW` defaults to `off`. Enabling it adds a prose review
of the diff and a conversion step in the multi-agent pipeline. The runtime
still checks the resulting quotes. Account for the extra calls before
enabling it.

Restart ARW after editing the environment. Check the review settings on
the dashboard (`npm start`, then Settings).

## Step 5. Repositories

A GitHub PR review needs a local clone of the repository, mapped in `config/repos.json`. Ask the user
which repositories they want to review and where the clones are (or should go). Then either:

- clone it (`git clone <url> <folder>`) if the user agrees, and add it in the dashboard (Settings >
  Repositories), or
- write `config/repos.json` following `config/repos.example.json`:

```json
{ "repos": { "owner/name": { "checkout": "D:/src/name", "remote": "origin" } } }
```

Use forward slashes in paths on Windows. A local review needs no mapping.
For a checkout with a commit and staged changes, the model-assisted command
is `node src/cli/arw.js review --local ../shop --mode staged --base HEAD`.
Confirm the scope and permission to send code before running it.

## Step 6. Verify

Start with offline checks and report each result.

```bash
node src/cli/arw.js setup --check
npm test
```

With permission for live calls, run `npm run doctor` for the selected
executor or `node src/cli/arw.js doctor --provider` for additional provider
probes. Read the model preflight separately from `gh auth` and ticket
integration checks. A failed GitHub login can fail the diagnostic even
when the preflight succeeded. Explain each relevant warning.

Only if requested, review a PR the user chose. Replace both placeholders.

```bash
node src/cli/arw.js review --repo owner/name --pr 123
```

It prints where the report is (`runs/prs/<owner>__<name>__<pr>/.../report.md`). `npm start` opens the
dashboard to browse it. Publishing to GitHub is a separate, explicit step (`arw publish ... --dry-run`
first); do not publish without the user asking.

## Step 7. Report readiness

List the tools found, installed and still missing. Identify optional items.
Record the preset, model, effort and authentication method without secrets.
Include test counts and diagnostic results. Explicitly list any checks skipped,
including a live review or Java resolution when applicable.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `doctor`: model not available | the codex login or provider does not offer `CODEX_MODEL`; pick a model it offers |
| BYOK: `setup --check` says "workers do not load it" | set `CODEX_USE_USER_CONFIG=1` in `.env` |
| BYOK: every call fails with 401 / not logged in | check the variable named by `env_key` is set, in a new terminal; then `arw doctor --provider` |
| `no local checkout for owner/name` | add the repository to `config/repos.json` |
| a provider rejects structured output | set `CODEX_OUTPUT_SCHEMA=0` |
| winget is missing, or an install asks for admin rights | run the script again without admin: it installs per user, or a portable Node; for git and gh it prints the portable download |

[Documentation index](docs/README.md)
