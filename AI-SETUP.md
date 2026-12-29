# Set up ARW with a coding assistant

If you already have a coding assistant, open this checkout and ask it to
“Read AI-SETUP.md and set up ARW on this machine.” For manual setup, use
[the installation guide](docs/setup.md).

## Start on a new machine

1. Run `git clone https://github.com/vndkubi/review-workflows.git` or download
   the ZIP from GitHub if Git is missing. Open the extracted directory.
2. Run `powershell -ExecutionPolicy Bypass -File scripts\setup.ps1 -SkipDoctor` on Windows
   or `scripts/setup.sh --skip-doctor` on macOS or Linux. Review each installation prompt.
   Use `-Byok` or `--byok` for a provider key.
3. Complete sign-in yourself. Choose a subscription or follow Step 3b to use
   your own provider. Keep credentials out of the assistant conversation.
4. Start your assistant in this directory. With Codex, run
   `codex "Read AI-SETUP.md and set up this tool on my machine."`

## Instructions for the assistant

Prepare the machine for a first static review. Work in the user's language.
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
- `npm run doctor` makes one tiny model call; `arw doctor --provider` makes a few. Say so before running
  them. A full review makes many calls: run one only when the user asks, on a PR they name.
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

If Node LTS (22, 24 or 26) is already there, `node src/cli/arw.js setup --check` gives the same report. Show the user a
short table: item, found or missing, needed for what.

| Item | Needed for |
|---|---|
| Node LTS (22, 24 or 26), git | everything |
| codex CLI, signed in (subscription) or configured with a provider key (BYOK) | every model call |
| GitHub CLI, signed in | reviews of GitHub PRs (not local reviews or tickets from a file) |
| JDK 11+ (optional) | precise Java call resolution; without it a structural index is used |

## Step 2. Install what is missing

With the user's consent, run the setup script without the check flag. It installs only what is missing,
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

When the script reaches sign-in, stop and ask the user which way they use codex (Step 3a or 3b), and
let them run the sign-in themselves; then continue.

## Step 3a. Codex with a subscription

The user runs `codex login` (or `codex login --device-auth` when no browser can open on this machine).
`codex login status` then succeeds, and `CODEX_MODEL` must be a model their plan offers.

## Step 3b. Codex with your own provider key (BYOK)

Nothing to sign in to. The provider goes into the user's codex config, which ARW workers load only when
asked to:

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
4. Say that it makes a few tiny calls, then run `node src/cli/arw.js doctor --provider` and apply the
   `suggested .env` line it prints. If the provider rejects structured output, set `CODEX_OUTPUT_SCHEMA=0`.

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

3. In ARW's `.env`, set the model offered by that provider.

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

## Step 4. Settings

`arw setup` creates a minimal `.env` when it is missing; every setting left out keeps its default. Go
through these with the user:

- `CODEX_MODEL`: default `gpt-6-luna`. It must be available to the user's codex login or provider.
- `CODEX_EFFORT` controls reasoning effort. Use `managed` if the provider chooses it.
- `ARW_OUTPUT_LANGUAGE`: language of finding titles and explanations (quotes stay verbatim).
- Jira / Confluence: only if the user reviews against tickets; the user fills the tokens.

`ARW_PLAIN_REVIEW` defaults to `off`. Enabling it adds a prose review
of the diff and a conversion step in the multi-agent pipeline. The runtime
still checks the resulting quotes. Account for the extra calls before
enabling it.

Choose a preset with the user. The fast preset sets a 20-call limit for
standard reviews. Thorough sets 120. Reviewer sessions have
[separate limits](docs/reviewer-implementation.md#start-a-session).

```bash
node src/cli/arw.js setup --preset thorough     # or fast
```

All settings are also on the dashboard (`npm start`, then Settings).

## Step 5. Repositories

A GitHub PR review needs a local clone of the repository, mapped in `config/repos.json`. Ask the user
which repositories they want to review and where the clones are (or should go). Then either:

- clone it (`git clone <url> <folder>`) if the user agrees, and add it in the dashboard (Settings >
  Repositories), or
- write `config/repos.json` following `config/repos.example.json`:

```json
{ "repos": { "owner/name": { "checkout": "D:/src/name", "remote": "origin" } } }
```

Use forward slashes in paths on Windows.

## Step 6. Verify

Run, in order, and show the result of each:

```bash
npm test                         # no network, no model calls; expect 0 failures
npm run doctor                   # one tiny codex call; fix every "fix:" line or explain it
```

If the user agrees, one small review end to end, on a PR they choose:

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
