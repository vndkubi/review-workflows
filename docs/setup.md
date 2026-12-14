# Install ARW and connect a repository

Run commands from the ARW checkout. In these guides, `arw` stands for `node src/cli/arw.js`.
Start with `arw setup --check`. This inspects the machine offline. Use the
[assistant runbook](../AI-SETUP.md) if someone else is walking you through setup.

## Choose an installer

Run the script for your operating system. It asks before installing missing tools.
Use `-CheckOnly` or `--check-only` for an inventory without installation.

```powershell
powershell -ExecutionPolicy Bypass -File scripts\setup.ps1 [-WithJava] [-Byok]
```
```bash
scripts/setup.sh [--with-java] [--byok]
```

Square brackets mark optional switches. Omit the brackets when running a command.
On Windows, the script can use a per-user installation or a portable Node distribution.
Use the Java switch for compiler analysis. The BYOK switch skips the Codex login offer.

## Set a review budget

Use `arw setup --preset fast` or the dashboard setup wizard to create missing
configuration files. Applying a preset writes the settings listed below.

| Preset | Review mode | Effort | Model call limit |
| --- | --- | --- | --- |
| `fast` | Single agent | Low | 20 |
| `thorough` | Multi-agent | High | 120 |

**Settings → Overview** shows the model, effort, language, workers, review mode, ticketless PR
handling and both budget limits. Search across categories by name or key, or select **Customized**
to see saved .env values that differ from defaults. Review pending edits across categories before
saving. **Workspace & diagnostics** contains repositories, the MCP server, doctor and storage tools.

## Connect your tools

The default Codex model is `gpt-6-luna`. Check provider access before a live run.

| Needed | For |
|---|---|
| Node ≥ 20 (npm comes with it), git, codex CLI + `codex login` (or a BYOK provider: [AI-SETUP.md](../AI-SETUP.md) Step 3b) | Default review workflow |
| GitHub CLI + `gh auth login` | GitHub PR reviews and publishing (not local reviews or tickets from a file) |
| JDK 11+ (optional) | precise Java impact analysis; without it a structural index is used (`ARW_JAVA_AST=off`) |

`CODEX_BIN` may point at a standalone codex binary instead of the npm package.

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

## Supply ticket evidence

- **MCP** (when Jira/Confluence are not reachable from this machine): copy `config/mcp.example.json` to
  `config/mcp.json` and point it at a stdio command (for example `docker run ... mcp-atlassian`) or an HTTP
  MCP URL with headers. Tool names and arguments are configurable; the defaults match `mcp-atlassian`
  (`jira_get_issue`, `confluence_get_page`, `confluence_search`). `npm run doctor` checks the connection
  and the mapped tools.
- **REST**: `JIRA_URL` + `JIRA_PAT` (Server/DC) or `JIRA_EMAIL` + `JIRA_API_TOKEN` (Cloud), plus
  `CONFLUENCE_URL`.
- **File**: `arw ticket KEY --from-file ticket.md --extra page.md`.

Run `npm run doctor` once you are ready for a live model call.
For authentication errors, see [setup troubleshooting](../AI-SETUP.md).

[Documentation index](../README.md#documentation)
