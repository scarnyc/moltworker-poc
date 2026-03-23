# MCP Tool Integration Design

**Date:** 2026-03-23
**Status:** Draft
**Backlog:** v.2 — MCP tool integration for OpenClaw container

## Problem

OpenClaw runs inside the container but has zero tools. The Worker has 31 MCP tools ready at `POST /api/mcp` (Google, Jira, Brave, Telegram, browser, memory, tasks, etc.) with a full security pipeline (audit, rate limiting, loop guard, credential filtering, PII scrubbing). A stdio bridge (`container/mcp-bridge.js`) exists to forward JSON-RPC from OpenClaw to the Worker, but OpenClaw has no working config to register it.

Previous attempts to add MCP config crashed OpenClaw:
- `mcpServers` (top-level) — crashes because `OpenClawSchema.strict()` rejects unknown top-level keys
- `mcp.servers` — valid Zod schema key, but was tested alongside other crashing keys (`commands.mcp`, `allow`, `fs.workspaceOnly`) so the crash was misattributed
- `commands.mcp` — enables the `/mcp` slash command, separate concern

## Architecture Principle

Execution runtime is decoupled from the agentic loop. OpenClaw drives its own agent loop inside the container (decides WHAT to do). The Worker executes tools at the edge (does HOW with real credentials). The MCP bridge is the decoupling layer — no credentials cross the boundary.

```
OpenClaw (container)          mcp-bridge.js (stdio)         Worker (edge)
┌─────────────────┐          ┌──────────────────┐          ┌─────────────────────┐
│ Agent loop       │─stdin──▶│ JSON-RPC → HTTP   │─POST───▶│ /api/mcp            │
│ Decides tool use │◀stdout──│ HTTP → JSON-RPC   │◀────────│ Security pipeline   │
│ Sees results     │          │ Bearer auth       │          │ Credential injection│
│ No credentials   │          │ No credentials    │          │ 31 tools            │
└─────────────────┘          └──────────────────┘          └─────────────────────┘
```

## Investigation Findings

### Reverse-Engineering OpenClaw's Config Schema (v2026.3.22)

The installed OpenClaw npm package contains Zod schemas that confirm:

**`mcp.servers` is a valid top-level config key.** Schema:
```typescript
const McpServerSchema = z.object({
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  cwd: z.string().optional(),
  workingDirectory: z.string().optional(),
  url: z.string().url().optional()
}).catchall(z.unknown());

const McpConfigSchema = z.object({
  servers: z.record(z.string(), McpServerSchema).optional()
}).strict().optional();
```

**Only stdio transport is supported.** `resolveStdioMcpServerLaunchConfig` accepts entries with `command` set. Entries with only `url` are rejected: "only stdio MCP servers are supported right now."

**Caution:** GitHub issue #39225 reports ACPX hardcodes `mcpServers: []` in session creation, potentially ignoring config. This may be version-dependent.

### mcporter (Fallback Option)

[mcporter](https://github.com/steipete/mcporter) is a standalone MCP runtime by steipete. Not part of OpenClaw core — it's an independent npm package the community uses as a workaround. Supports HTTP transport natively, has an OpenClaw skill pattern, and runs as a daemon for connection pooling.

## Design: Phased Approach

### Phase 1 — `mcp.servers` Config Fix

Add the `mcp.servers` block to `openclaw.json` in isolation. No other config changes.

**Config addition** (both `openclaw.json` and `container/config/.openclaw/openclaw.json`):
```json
{
  "mcp": {
    "servers": {
      "moltworker": {
        "command": "node",
        "args": ["/root/mcp-bridge.js"],
        "env": {
          "MCP_SERVER_URL": "${MCP_SERVER_URL}",
          "SANDBOX_AUTH_TOKEN": "${SANDBOX_AUTH_TOKEN}"
        }
      }
    }
  }
}
```

**Changes:**
- `container/config/.openclaw/openclaw.json` — add `mcp.servers` block
- `openclaw.json` — add same block (keep in sync)
- Rebuild container image + deploy

**No Worker-side changes. No new code. Config only.**

**Data flow:**
```
OpenClaw → stdin → mcp-bridge.js → HTTP POST /api/mcp → Worker security pipeline → Tool execution
                                                                                         ↓
OpenClaw ← stdout ← mcp-bridge.js ← HTTP response ← Credential filter + PII scrub ← Results
```

**Pass/fail criteria:**

| Step | Method | Pass |
|------|--------|------|
| Config parse | Container starts | Non-zero stdout, no crash |
| Tool discovery | Container logs | `tools/list` returns 31 tools |
| Tool execution | Telegram: "search for Cloudflare Workers" | `brave_search` called, results in response |
| Audit trail | D1 audit_log | Tool call logged with session ID, hash chain intact |
| Credential isolation | Container logs + response | No API keys or tokens in output |

**Failure modes → proceed to Phase 2:**
- Config parse failure (0-byte output, container crashes)
- Config parses but tools don't connect (issue #39225)

### Phase 2 — mcporter Fallback (Only If Phase 1 Fails)

Install mcporter in the container. It talks HTTP directly to the Worker's MCP endpoint, bypassing the stdio bridge.

**Changes:**

1. `container/Dockerfile` — add `npm install -g mcporter`

2. New file `container/config/.mcporter/mcporter.json`:
```json
{
  "servers": {
    "moltworker": {
      "type": "http",
      "url": "${MCP_SERVER_URL}",
      "headers": {
        "Authorization": "Bearer ${SANDBOX_AUTH_TOKEN}"
      }
    }
  }
}
```

3. `container/Dockerfile` — copy mcporter config:
```dockerfile
RUN mkdir -p /root/.mcporter
COPY config/.mcporter/mcporter.json /root/.mcporter/mcporter.json
```

4. `container/entrypoint.sh` — start mcporter daemon before OpenClaw:
```bash
mcporter daemon start &
MCPORTER_PID=$!
```

5. New skill in R2 bucket `moltworker-skills/` — `mcporter-tools/SKILL.md` describing available tools and `mcporter call moltworker.<tool_name> '<json_args>'` usage pattern.

6. `container/mcp-bridge.js` remains but is unused (keep for reference).

**Pass/fail criteria:**

| Step | Method | Pass |
|------|--------|------|
| mcporter install | `mcporter --version` | Returns version |
| Daemon running | `mcporter daemon status` | Connected to moltworker |
| Tool listing | `mcporter list moltworker` | 31 tools listed |
| Skill invocation | Telegram message triggering tool | OpenClaw uses skill → mcporter → Worker |
| Same security checks | D1 audit + credential filter | Same pass criteria as Phase 1 |

**Trade-offs vs Phase 1:**
- Adds ~15MB to container image
- Tool calls are skill invocations, not native MCP — less elegant discovery
- Extra process (mcporter daemon) in container
- But: guaranteed to work regardless of OpenClaw's native MCP state

### Config Reconciliation (Follow-On, Either Phase)

After MCP tools are confirmed working, investigate the other crashing config fields independently:

- `"allow": ["group:fs"]` — gives OpenClaw filesystem tools (currently missing)
- `"fs": { "workspaceOnly": true }` — confines file ops to `/root/.openclaw/workspace/` (Invariant #12)

If they work: add back to both config files. OpenClaw gets fs tools + MCP tools.
If they don't: OpenClaw runs with MCP tools only. File access could be added as Worker MCP tools (`workspace_read`, `workspace_write`) if needed.

## Security Analysis

No security invariants are affected by this change:

| # | Invariant | Impact |
|---|-----------|--------|
| 1 | No credentials in agent output | Unchanged — Worker filters before returning to bridge |
| 2 | All tool calls audited | Unchanged — Worker audit pipeline processes all MCP calls |
| 3 | Tool policy enforcement | Unchanged — Worker three-tier policy evaluates every call |
| 8 | SSRF blocked | Unchanged — Worker validates egress destinations |
| 9 | Rate limiting | Unchanged — Worker per-session rate limiter |
| 10 | PII scrubbed | Unchanged — Worker scrubs before returning |
| 11 | Loop guard | Unchanged — Worker SHA-256 fingerprint dedup |

The bridge (`mcp-bridge.js`) and mcporter are both transparent proxies. Neither holds credentials or modifies tool results. The Worker remains the sole security boundary.

## Out of Scope

- Worker MCP server changes (already handles `tools/list` and `tools/call`)
- New tools
- HITL confirmation flow (separate backlog item)
- Telegram webhook changes
- Security pipeline changes

## Implementation Sequence

1. **Branch:** `feature/MW-mcp-tool-integration`
2. **Phase 1:** Config change → rebuild → deploy → smoke test (fast — config only)
3. **Phase 2 (if needed):** Dockerfile + entrypoint + mcporter config + skill → rebuild → deploy → smoke test
4. **Config reconciliation:** Investigate `allow`/`fs.workspaceOnly` independently
5. **Update BACKLOG.md:** Mark MCP integration complete, update CLAUDE.md conventions

## Branch

`feature/MW-mcp-tool-integration`
