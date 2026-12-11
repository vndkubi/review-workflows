# Set up ARW with an AI assistant

Give this file to a coding assistant (Codex, Claude Code, Copilot agent) opened in a fresh clone of this
repository, with a message such as:

> Read AI-SETUP.md and set up this tool on my machine.

## Before any assistant exists: a blank machine

ARW and the assistant both need Node, and ARW needs the codex CLI anyway, so on a machine with nothing
installed run the setup script first and ask the assistant second:

1. Get the repository: `git clone https://github.com/vndkubi/review-workflows.git`, or "Download ZIP" on
   GitHub when git is not installed yet (the script installs git: ARW still needs it to read the
   repositories it reviews).
2. In the repository folder run `powershell -ExecutionPolicy Bypass -File scripts\setup.ps1` on Windows,
   or `scripts/setup.sh` on macOS / Linux. It installs Node, git and the codex CLI, asking before each one.
3. Sign in to codex in one of two ways: a ChatGPT / codex subscription (`codex login`), or your own key
   for a provider (BYOK, Step 3b below).
4. Start the assistant in the repository folder, here codex itself:
   `codex "Read AI-SETUP.md and set up this tool on my machine."`

Everything below the line is the instruction for the assistant.

---

You are setting up **ARW** (agent-review-workflows) on the user's machine. ARW reviews pull requests with
`codex exec` workers; trusted Node scripts in `src/lib/` decide what is valid. Reviews are static: ARW
never builds or runs the reviewed code. Your job is to get it to a state where `npm test` passes,
`npm run doctor` is clean (or every warning is explained), and one review can run. Reply in the user's
language.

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

## Step 1: what the machine has

Windows:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\setup.ps1 -CheckOnly
```

macOS / Linux:

```bash
scripts/setup.sh --check-only
```

If Node 20+ is already there, `node src/cli/arw.js setup --check` gives the same report. Show the user a
short table: item, found or missing, needed for what.

| Item | Needed for |
|---|---|
| Node ≥ 20, git | everything |
| codex CLI, signed in (subscription) or configured with a provider key (BYOK) | every model call |
| GitHub CLI, signed in | reviews of GitHub PRs (not local reviews or tickets from a file) |
| JDK 11+ (optional) | precise Java call resolution; without it a structural index is used |

## Step 2: install what is missing

With the user's consent, run the setup script without the check flag. It installs only what is missing,
asks before each install, and then runs `arw setup` and `arw doctor`:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\setup.ps1 -WithJava
```

```bash
scripts/setup.sh --with-java
```

Leave out `-WithJava` / `--with-java` when the user does not review Java.

When the script reaches sign-in, stop and ask the user which way they use codex (Step 3a or 3b), and
let them run the sign-in themselves; then continue.

## Step 3a: codex with a subscription

The user runs `codex login` (or `codex login --device-auth` when no browser can open on this machine).
`codex login status` then succeeds, and `CODEX_MODEL` must be a model their plan offers.

## Step 3b: codex with your own provider key (BYOK)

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

## Step 4: settings

`arw setup` creates a minimal `.env` when it is missing; every setting left out keeps its default. Go
through these with the user:

- `CODEX_MODEL`: default `gpt-6-luna`. It must be available to the user's codex login or provider.
- `CODEX_EFFORT`: `max` gives the most findings; `high` costs less; `managed` for providers that fix it.
- `ARW_OUTPUT_LANGUAGE`: language of finding titles and explanations (quotes stay verbatim).
- Jira / Confluence: only if the user reviews against tickets; the user fills the tokens.

Settings that found the most defects when measured on 17 open PRs:

```
CODEX_EFFORT=max
ARW_SMALL_PR=off
ARW_PLAIN_REVIEW=on
```

`ARW_PLAIN_REVIEW=on` is the default: a plain senior-engineer review of the whole PR runs inside the
pipeline, and its findings are quote-checked and red-teamed like the rest.

A preset sets the cost-related settings in one step:

```bash
node src/cli/arw.js setup --preset thorough     # or fast
```

All settings are also on the dashboard (`npm start`, then Settings).

## Step 5: repositories

A GitHub PR review needs a local clone of the repository, mapped in `config/repos.json`. Ask the user
which repositories they want to review and where the clones are (or should go). Then either:

- clone it (`git clone <url> <folder>`) if the user agrees, and add it in the dashboard (Settings >
  Repositories), or
- write `config/repos.json` following `config/repos.example.json`:

```json
{ "repos": { "owner/name": { "checkout": "D:/src/name", "remote": "origin" } } }
```

Use forward slashes in paths on Windows.

## Step 6: verify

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

## Step 7: report to the user

Finish with:

- a table of what is installed, what was installed now, and what stays optional and missing;
- the settings chosen (model, effort, preset) and the auth mode (subscription or BYOK);
- the commands run and their results (`npm test` counts, `doctor` lines);
- what is not verified yet (for example: no review run yet, no JDK for a Java project).

Common problems:

| Symptom | Cause and fix |
|---|---|
| `doctor`: model not available | the codex login or provider does not offer `CODEX_MODEL`; pick a model it offers |
| BYOK: every call fails with 401 / not logged in | workers do not load the provider: set `CODEX_USE_USER_CONFIG=1`; check the variable named by `env_key` is set, in a new terminal |
| `no local checkout for owner/name` | add the repository to `config/repos.json` |
| a provider rejects structured output | set `CODEX_OUTPUT_SCHEMA=0` |
| winget is missing, or an install asks for admin rights | install that tool by hand (the script prints where from), then run it again |
