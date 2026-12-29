# Install ARW and connect a repository

Clone the project and run the remaining commands from its root. In these
guides, `arw` stands for `node src/cli/arw.js`.

```bash
git clone https://github.com/vndkubi/review-workflows.git
cd review-workflows
node src/cli/arw.js setup --check
```

Look for **Offline checks** and **Model review** in the output. If only
offline checks are ready, you can already run `node src/cli/arw.js demo`
or [inspect staged changes](offline-checks.md). A missing provider
login only matters when you need a model.

## Choose an installer

Use the latest patch of Node.js 26 LTS for a new installation. If you have
Node 20, upgrade before running setup. The installers, setup and doctor
check the major version and the [Node.js support schedule](https://github.com/nodejs/Release/blob/main/schedule.json)
offline. ARW retires 22, 24 and 26 on April 30 UTC in 2027, 2028 and
2029 respectively. This check does not verify patch freshness.

If you already have a supported Node.js LTS release (22, 24 or 26) and Git, you can skip installation
for the offline workflow. For a guided setup, use the script for your OS.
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
| Model review | Codex CLI and `codex login` or a [configured provider key](../AI-SETUP.md#step-3b-codex-with-your-own-provider-key-byok) |
| GitHub PR review | GitHub CLI, `gh auth login` and a mapped clone |
| Java compiler analysis | JDK 11 or later. Without it ARW can use the structural index. |

The default model is `gpt-6-luna`. Check that your provider offers the
configured model. Set `CODEX_BIN` if you use a standalone executable.

## Set a review budget

Choose one preset. To create missing configuration files and apply the
fast preset, run `node src/cli/arw.js setup --preset fast`.

| Standard review preset | Mode | Effort | Model call limit |
| --- | --- | --- | ---: |
| `fast` | One reviewer over the diff | Low | 20 |
| `thorough` | Multiple review stages | High | 120 |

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
Use `arw review --local D:/src/payment-api --mode staged` to skip GitHub entirely.
Both review paths use a model. Keep credentials in local settings and out of Git.

## Supply ticket evidence (optional)

- **MCP** (when Jira/Confluence are not reachable from this machine): copy `config/mcp.example.json` to
  `config/mcp.json` and point it at a stdio command (for example `docker run ... mcp-atlassian`) or an HTTP
  MCP URL with headers. Tool names and arguments are configurable; the defaults match `mcp-atlassian`
  (`jira_get_issue`, `confluence_get_page`, `confluence_search`). `npm run doctor` checks the connection
  and the mapped tools.
- **REST**: `JIRA_URL` + `JIRA_PAT` (Server/DC) or `JIRA_EMAIL` + `JIRA_API_TOKEN` (Cloud), plus
  `CONFLUENCE_URL`.
- **File**: `arw ticket KEY --from-file ticket.md --extra page.md`.

Run `npm run doctor` only when you are ready for a live model call.
Then choose [one PR with a local decision](reviewer-implementation.md)
or a [standard review](review.md).
For authentication errors, see [setup troubleshooting](../AI-SETUP.md).

[Documentation index](README.md)
