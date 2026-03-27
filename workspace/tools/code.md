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
