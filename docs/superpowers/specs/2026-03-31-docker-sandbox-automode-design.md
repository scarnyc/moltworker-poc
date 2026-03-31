# Design: Docker Sandbox + Auto Mode as Default Claude Code Environment

**Date**: 2026-03-31
**Status**: Draft

## Context

Claude Code currently runs with macOS sandbox + auto mode (`defaultMode: "auto"` in `settings.json`). This provides process-level isolation and classifier-based safety checks, but macOS sandbox only partially blocks file access outside the project and allows unrestricted network access.

Docker Sandboxes (`sbx` CLI) provide hypervisor-level isolation with a separate kernel per sandbox, deny-by-default networking, and credential injection at the HTTP header level. Combined with auto mode's classifier-based behavioral safety, this is the strongest available security posture for Claude Code development.

Additionally, two new tools need documentation:
- **Docker MCP Toolkit** — container management tools (image search, compose generation, container logs)
- **Telegram plugin** — messaging bridge with access control, just installed but undocumented

## Design

### 1. Install Docker Sandbox CLI

**Prerequisites**: Docker Desktop 4.62+

```bash
brew install docker/tap/sbx
sbx login
```

### 2. Shell function: `claude` wraps `sbx run claude` with auto mode

Add to `~/.zshrc`:

```bash
claude() {
  if command -v sbx &>/dev/null && docker info &>/dev/null 2>&1; then
    sbx run claude "$(pwd)" -- --enable-auto-mode "$@"
  else
    echo "⚠ Docker not running — falling back to native claude"
    command claude --enable-auto-mode "$@"
  fi
}
```

- Every `claude` invocation runs inside a Docker microVM with auto mode
- Falls back to native `claude` (with auto mode) if Docker Desktop isn't running
- All CLI args pass through via `"$@"` (e.g., `--channels`, `-p`, `--permission-mode plan`)
- The real `claude` binary stays on PATH (accessible via `command claude`)

### 3. Security posture (two complementary layers)

| Layer | What it provides | Mechanism |
|-------|-----------------|-----------|
| **Docker microVM** (containment) | Filesystem isolation, network isolation, credential injection | Separate kernel, deny-by-default networking, API keys injected at HTTP header level by host proxy — never enter VM |
| **Auto mode** (behavioral safety) | Scope escalation detection, prompt injection defense, destructive action blocking | Classifier reviews each action before execution; blocks force push, mass deletion, production deploys, data exfiltration |
| **Git guardrails hook** (defense-in-depth) | Destructive git command blocking | PreToolUse hook still applies — workspace is direct-mounted |

**What Docker microVM protects (beyond macOS sandbox)**:
- File access outside project: fully blocked (mount-based, not process-based)
- Network access: deny-by-default, only explicitly allowed domains reachable via host proxy
- Raw TCP/UDP/ICMP: completely blocked
- System command side effects: VM-isolated (separate kernel)
- Credential exposure: API keys never enter VM; injected at HTTP header level

**What auto mode protects (on top of containment)**:
- Scope escalation beyond the stated task
- Prompt injection from file/web content (classifier never sees tool results)
- Destructive source control (force push, push to main)
- Production deploys and migrations
- Mass deletion, IAM permission grants
- Downloading and executing untrusted code (`curl | bash`)

### 4. Network policy review

After first launch, review and tighten default allowed domains:

```bash
sbx policy ls          # View current allowed domains
sbx policy rm <domain> # Remove unnecessary wildcards
```

Default includes broad wildcards like `*.googleapis.com` — remove entries not needed for development work.

### 5. MCP server strategy: Claude.ai cloud MCPs

**Retire local MCP servers** — Claude.ai provides cloud-hosted MCP integrations that work regardless of Docker:
- Slack, Atlassian, Granola, Cloudflare Developer Platform, Context7, Indeed

These handle OAuth/credentials server-side. No envchain, no host passthrough, no local MCP processes needed.

**Keep local `.mcp.json` as fallback** — existing markitdown, context7, gmail, calendar entries remain for native `claude` fallback sessions. Inside Docker, they are not available (sandbox doesn't mount `~/.claude/.mcp.json`).

### 6. Docker MCP Toolkit (container management tools)

Install for managing containers, Docker Hub search, and compose generation:

```bash
claude mcp add MCP_DOCKER -s user -- docker mcp gateway run
```

Add to `~/.claude/settings.json` allow list:
```json
"mcp__MCP_DOCKER__*"
```

This gives Claude tools to interact with Docker Desktop — separate from the sandbox containment.

### 7. Documentation updates

#### User CLAUDE.md (`~/.claude/CLAUDE.md`)

**Add Docker Sandbox section** (new section, near top):
```markdown
### Docker Sandbox (Default Environment)

All Claude Code sessions run inside Docker microVM sandboxes via `sbx run claude`.
Shell function in `~/.zshrc` wraps `claude` → `sbx run claude` with `--enable-auto-mode`.
Falls back to native `claude` if Docker Desktop isn't running.

Security layers:
- Docker microVM: filesystem/network containment, credential injection at HTTP header level
- Auto mode: classifier-based behavioral safety (blocks scope escalation, prompt injection)
- Git guardrails hook: blocks destructive git operations (mounted from host)

Manage network policies: `sbx policy ls`, `sbx policy rm <domain>`.
```

**Add Docker MCP subsection** under MCP Servers & Tools:
```markdown
### Docker MCP

Container management via Docker Desktop MCP Toolkit. Requires Docker Desktop 4.62+.

Tools: image search (Docker Hub), compose generation, container management, logs.
Installed via: `claude mcp add MCP_DOCKER -s user -- docker mcp gateway run`
```

**Add Telegram rows** to Enabled Plugins table (new Messaging category):
```markdown
### Messaging

| Plugin | Command | Description |
|--------|---------|-------------|
| telegram | `/telegram:configure` | Set up Telegram bot token and access policy |
| | `/telegram:access` | Manage allowlist, pairings, group access |
```

#### Project CLAUDE.md (`CLAUDE.md` in moltworker-poc)

**Add Telegram Channel section** in Automations:
```markdown
### Telegram Channel

Messaging bridge via `telegram` plugin. Bot token stored in
`~/.claude/channels/telegram/.env`. Launch with
`--channels plugin:telegram@claude-plugins-official`.

| Skill | Purpose |
|-------|---------|
| `/telegram:configure` | Set up bot token, check status |
| `/telegram:access` | Pair users, manage allowlist, group policy |

MCP tools: `reply`, `react`, `edit_message`.
Access policy: `~/.claude/channels/telegram/access.json`.
```

### 8. Settings.json updates

Add to `~/.claude/settings.json` allow array:
```json
"mcp__MCP_DOCKER__*"
```

Note: `defaultMode: "auto"` already set — this continues to apply for native fallback sessions. Inside Docker sandbox, `--enable-auto-mode` is passed explicitly.

## Files modified

| File | Change |
|------|--------|
| `~/.zshrc` | Add `claude()` shell function |
| `~/.claude/.mcp.json` | Docker MCP entry (via `claude mcp add` CLI) |
| `~/.claude/settings.json` | `mcp__MCP_DOCKER__*` allow rule |
| `~/.claude/CLAUDE.md` | Docker Sandbox section, Docker MCP docs, Telegram plugin rows |
| `CLAUDE.md` (project) | Telegram Channel section in Automations |
| `~/.claude/docs/docker-sandbox-auto-mode.md` | Update status from "documentation only" to "implemented" |

## Verification

1. `brew install docker/tap/sbx && sbx login` — sbx CLI installed
2. `claude` (from any project dir) — launches inside Docker sandbox with auto mode
3. `sbx policy ls` — review and tighten network policies
4. `/mcp` — Docker MCP server appears in the list
5. Read `~/.claude/CLAUDE.md` — Docker Sandbox + Docker MCP sections present
6. Read project `CLAUDE.md` — Telegram Channel section in Automations
7. Kill Docker Desktop → `claude` — graceful fallback to native with auto mode
8. `/telegram:configure` — Telegram plugin skill responds

## What changes vs current setup

| Aspect | Before | After |
|--------|--------|-------|
| Isolation | macOS process sandbox | Docker hypervisor (separate kernel) |
| Network | Unrestricted | Deny-by-default, host proxy |
| Credentials | envchain (macOS Keychain) | Host proxy injection (keys never enter VM) |
| Permission model | Auto mode (classifier) | Auto mode (classifier) — unchanged |
| MCP servers | Local (npx/uvx via .mcp.json) | Claude.ai cloud MCPs + Docker MCP Toolkit |
| Startup overhead | ~0s | ~2-5s (microVM boot) |
| Fallback | N/A | Native claude + auto mode if Docker is down |
