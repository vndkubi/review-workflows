# Install ARW and connect a repository

Choose a starting point. [Offline checks](offline-checks.md) need Git and a
supported Node.js LTS release. A model review also needs a
[configured executor](#connect-your-tools). Only GitHub PR reviews need
[a mapped clone](#map-the-repository-before-your-first-pr) for the examples below.

If Node.js or Git is missing, see [Choose an installer](#choose-an-installer).
Otherwise clone ARW and run commands from its root. In these guides,
`arw` stands for `node src/cli/arw.js`.

```bash
git clone https://github.com/vndkubi/review-workflows.git
cd review-workflows
node src/cli/arw.js setup --check
```

`setup --check` leaves the project files unchanged and makes no model call.
Read the two readiness lines separately.

| Output | Next step |
| --- | --- |
| **Offline checks READY** | Run `node src/cli/arw.js demo` or [inspect staged changes](offline-checks.md). You can stop here. |
| **Offline checks NOT READY** | Check Node.js and Git on your path. |
| **Model review NOT READY** | Inspect the missing Codex checks. The command can exit 1 while the offline path is usable. If you selected [Copilot](#use-github-copilot-cli), see its separate check below. |
| **Model review READY** | The local Codex checks succeeded. A live request is still needed to verify model access. |

## Choose an installer

Use the latest patch of Node.js 26 LTS for a new installation. If you have
Node 20, upgrade before running setup. The installers, setup and doctor
check the major version and the [Node.js support schedule](https://github.com/nodejs/Release/blob/main/schedule.json)
offline. ARW retires 22, 24 and 26 on April 30 UTC in 2027, 2028 and
2029 respectively. This check does not verify patch freshness.

If you already have a supported Node.js LTS release (22, 24 or 26) and Git, you can skip installation
for the offline workflow. For a guided Codex setup, use the script for your OS.
These commands skip the live diagnostic while you configure the provider.

```powershell
powershell -ExecutionPolicy Bypass -File scripts\setup.ps1 -SkipDoctor
```

```bash
scripts/setup.sh --skip-doctor
```

Use `-CheckOnly` or `--check-only` for an inventory. Add `-WithJava`
or `--with-java` for compiler analysis. For a provider key, add `-Byok`
or `--byok` to skip the Codex login offer. Follow the
[assistant runbook](../AI-SETUP.md) for authentication and troubleshooting.

## Connect your tools

| Task | Requirements |
| --- | --- |
| Demo or offline diff | a supported Node.js LTS release (22, 24 or 26) and Git |
| Model review with Codex (default) | Codex CLI and `codex login` or a [configured provider key](../AI-SETUP.md#step-3b-codex-with-your-own-provider-key-byok) |
| Ordinary model review with Copilot | [GitHub Copilot CLI](#use-github-copilot-cli) and credentials available to the worker |
| [Whole-repository review](repository-review.md#data-handling) | Preview needs no model. Live review uses Codex with user configuration disabled. Copilot is unsupported for this workflow. |
| Restricted payment review | Codex CLI with [payment isolation](payment-data.md). A separate [payment BYOK configuration](../AI-SETUP.md#payment-byok) can replace a Codex login. |
| GitHub PR review | GitHub CLI, `gh auth login` and a mapped clone |
| Java compiler analysis | JDK 11 or later. Without it ARW can use the structural index. |

The Codex default model is `gpt-6-luna`. Check that your provider offers the
configured model. Set `CODEX_BIN` if you use a standalone executable.

### Use GitHub Copilot CLI

For ordinary jobs, install GitHub Copilot CLI and set `ARW_EXECUTOR=copilot`
in ARW's `.env`. Set `COPILOT_BIN` if ARW cannot find the executable.
Workers use a private `COPILOT_HOME`. For GitHub authentication, make
`COPILOT_GITHUB_TOKEN` available in the host environment. Keep the value
out of the repository. The default worker environment excludes `GH_TOKEN`
and `GITHUB_TOKEN`. Signing in to `gh` for PR access is a separate step.

Choose a model available to Copilot. The executor reads `CODEX_MODEL` first,
then `COPILOT_MODEL`, then the CLI default. Check any stage-specific overrides
when switching. Restart ARW after editing the environment.

The installers and `setup --check` still check Codex. A missing Codex
login does not tell you whether Copilot works. If you authorize a live
diagnostic, `npm run doctor` checks the selected CLI and requests a model
response. Read **copilot preflight** separately from **gh auth**. A GitHub
CLI sign-in failure can make the overall diagnostic fail even for local use.
Restricted payment jobs reject Copilot.

## Set a review budget

Apply one preset **before** finalizing provider settings. To create missing
configuration files and apply the fast preset, run
`node src/cli/arw.js setup --preset fast`. Look for **Applied preset fast**.
Setup reports the environment it checked before writing the preset. A missing
Codex login can cause exit 1 even after the settings were written.

| Standard review preset | Mode | Effort | Model call limit |
| --- | --- | --- | ---: |
| `fast` | One reviewer over the diff | Low | 20 |
| `thorough` | Multiple review stages | High | 120 |

Each application writes `ARW_REVIEW_MODE`, `ARW_MAX_CALLS` and `CODEX_EFFORT`.
If your provider manages reasoning effort, set `CODEX_EFFORT=managed` in
`.env` **after** choosing or changing the preset. This applies to ordinary
and restricted BYOK jobs. Recheck custom limits and restart ARW.

Inspect the effective values in **Settings**. For a manually selected
PR in Reviewer mode, check the [session limits](reviewer-implementation.md#start-a-session)
before starting. A call limit alone cannot tell you the price of a run.

## Map the repository before your first PR

Setup can leave you with an empty map. In Settings, add the GitHub name and the
absolute path of the local clone. Alternatively, merge this entry into
`config/repos.json` without replacing your other repositories.

```json
{"repos":{"your-org/payment-api":{"checkout":"D:/src/payment-api","remote":"origin"}}}
```

Check that `git -C D:/src/payment-api remote -v` identifies the expected project.
For a [local model review](review.md#review-local-changes), skip the mapping.
Use a checkout with at least one commit and a staged change. Run
`arw review --local D:/src/payment-api --mode staged --base HEAD`.
This also works when the repository has no `main` branch. Both review paths
can send code to your provider. Keep credentials out of Git.

## Supply ticket evidence (optional)

- **MCP** (when Jira/Confluence are not reachable from this machine): copy `config/mcp.example.json` to
  `config/mcp.json` and point it at a stdio command (for example `docker run ... mcp-atlassian`) or an HTTP
  MCP URL with headers. Tool names and arguments are configurable; the defaults match `mcp-atlassian`
  (`jira_get_issue`, `confluence_get_page`, `confluence_search`). `npm run doctor` checks the connection
  and the mapped tools.
- **REST**: `JIRA_URL` + `JIRA_PAT` (Server/DC) or `JIRA_EMAIL` + `JIRA_API_TOKEN` (Cloud), plus
  `CONFLUENCE_URL`.
- **File**: `arw ticket KEY --from-file ticket.md --extra page.md`.

Run `npm run doctor` only when you are ready for a live model call and
checks against configured services. `arw doctor --provider` makes additional
requests per model.
Then choose [one PR with a local decision](reviewer-implementation.md)
or a [standard review](review.md).
For authentication errors, see [setup troubleshooting](../AI-SETUP.md).

[Documentation index](README.md)
