# Code & Git Tools

## delegate_code_task
Delegate a coding task to Claude Code (runs in separate container).
**Input:** command (string — the task description)
**Policy:** ask (requires HITL confirmation)
**Timeout:** 120s

## git_push
Push committed changes to GitHub via Git Data API (non-force).
**Input:** repo (string), branch (string), message (string)
**Policy:** ask (requires HITL confirmation, blocks main/master/production branches)

### Tips
- Local git operations (status, log, diff, add, commit) use container_git (local MCP tool)
- Network git (push/pull/fetch/clone) blocked at container — push goes through Worker
- Always commit locally before pushing

## container_openclaw_cli
Execute approved OpenClaw CLI diagnostic commands. Requires human approval via Telegram before execution.
**Input:** command (string — exact command from allowlist)
**Policy:** ask (Worker-mediated Telegram HITL — blocks up to 65s during approval)

### Available commands
- `openclaw security audit --deep` — security audit (text output)
- `openclaw security audit --deep --json` — security audit (JSON output)
- `openclaw status` — runtime status
- `openclaw gateway status` — gateway status

### Tips
- The tool blocks during the approval poll (up to 65s) — this is normal
- If approval times out, re-submit the command
- Only read-only diagnostic commands are available (no --fix, no mutations)
- Output is credential-filtered before returning
