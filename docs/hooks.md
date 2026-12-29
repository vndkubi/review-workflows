# Protect a development checkout

ARW's Git hooks check staged content and run tests before a push. Optional
Claude Code hooks catch some problems earlier. They operate on this project
while you develop ARW. They are separate from the review worker configuration.

## Enable and verify Git hooks

Run these commands once in each clone. Check the existing value first if you
already maintain a custom hooks directory.

```bash
git config --get core.hooksPath
git config core.hooksPath .githooks
git config --get core.hooksPath
```

The final command should print `.githooks`. Setting this value replaces the
local hooks path. Record any previous value so you can restore it.

| Hook | What it checks | How to respond |
| --- | --- | --- |
| [Pre-commit](../scripts/hooks/pre-commit.js) | Staged additions and modifications, including JavaScript syntax and private paths | Inspect `git diff --cached`. Unstage private files. Stage corrected JavaScript before trying again. |
| [Pre-push](../.githooks/pre-push) | The full offline suite through `node scripts/test.js` | Run `npm test` and investigate failures before retrying. Allow time for the full suite. |

The private list covers the personal handbook, local Claude state, `runs/`,
`wt/`, `evals/`, `_study/`, `.env`, the repository and MCP maps and project
policies. Generated `.claude/agents/` and `.claude/skills/` are exceptions.
The check reads the index. Fixing a file only on disk leaves its staged copy
unchanged. Path checks cannot detect every secret in an otherwise public file.

## Optional Claude Code hooks

Merge these entries into your private `.claude/settings.local.json`. Preserve
any other local hooks. Make sure both scripts exist in the active checkout.

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Edit|Write|MultiEdit|NotebookEdit",
        "hooks": [{ "type": "command", "command": "node \"$CLAUDE_PROJECT_DIR/scripts/hooks/guard-frozen-edit.js\"", "timeout": 20 }]
      }
    ],
    "PostToolUse": [
      {
        "matcher": "Edit|Write|MultiEdit",
        "hooks": [{ "type": "command", "command": "node \"$CLAUDE_PROJECT_DIR/scripts/hooks/test-touched.js\"", "timeout": 300 }]
      }
    ]
  }
}
```

### Before editing

[guard-frozen-edit](../scripts/hooks/guard-frozen-edit.js) rejects edits to
run evidence and checks for active ARW processes before allowing edits to
frozen code and policy. Exit 2 reports the reason. If a run is active, wait
for it or use a separate worktree. If the process lookup fails or times out,
the hook blocks the frozen edit because it cannot tell whether a run is
active. Check that process listing works and retry the edit. Other files
outside the frozen paths and run evidence do not require a process lookup.

Process detection can miss work started elsewhere. The runtime independently
verifies its frozen inputs.

### After editing

[test-touched](../scripts/hooks/test-touched.js) runs the matching test file
or up to three tests that import the changed module. Editing a test runs that
test. Unrelated files are skipped. A failure can reflect a partially completed
multi-file change. The hook reports it and leaves the edit in place.

To check the hooks safely, use a disposable clone with synthetic inputs.
Try staging invalid JavaScript, repairing only the working copy and then
restaging. The first two states should fail and the last should pass. Never
use actual credentials or private review artifacts as test inputs.

[Documentation index](README.md)
