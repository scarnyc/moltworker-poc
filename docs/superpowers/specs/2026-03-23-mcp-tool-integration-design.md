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

### Phase 0 — Worker MCP Protocol Compliance

The MCP protocol requires an `initialize` handshake before `tools/list` or `tools/call`. OpenClaw's MCP client sends `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{...}}` as its first message. The Worker's `handleMcpRequest` only handles `tools/list` and `tools/call` — it returns `-32601 Method not found` for anything else, which will crash the MCP handshake.

**Worker-side changes required:**

1. **`src/handlers/mcp-server.ts`** — Add `initialize` method handler:
   - Return `{ protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "moltworker", version: "1.0.0" } }`
   - Accept and no-op `notifications/initialized` (no response — it's a notification)
   - Return graceful `-32601` for other unknown methods (not HTTP 404)

2. **`container/mcp-bridge.js`** — Handle MCP notifications:
   - Notifications have no `id` field per JSON-RPC 2.0
   - Bridge should forward notifications to the Worker but suppress any response (don't write to stdout)
   - Parse each line, check for `id` presence, only write response to stdout if `id` was present

**Tests:**
- Unit test for `initialize` → correct response shape
- Unit test for `notifications/initialized` → 200 OK, no JSON-RPC response body
- Unit test for unknown method → `-32601` error (not HTTP 404)
- Unit test for bridge notification suppression

### Phase 1 — `mcp.servers` Config Fix

Add the `mcp.servers` block to `openclaw.json` in isolation. No other config changes.

**Config addition** (`container/config/.openclaw/openclaw.json` — the deployed config):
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

**Note on root `openclaw.json`:** The root-level `openclaw.json` contains `allow: ["group:fs"]` and `fs.workspaceOnly` which crash OpenClaw. It is for reference/local-dev only — the container config at `container/config/.openclaw/openclaw.json` is what gets deployed. Add the `mcp.servers` block to both, but only the container config is tested and deployed.

**Risk: `exec.security: "deny"` may block bridge spawning.** The container config has `"exec": { "security": "deny" }`. If OpenClaw uses the same exec security gate for MCP server process spawning (not just the agent's `exec` tool), the bridge subprocess will never start. Phase 1 pass/fail criteria must test this explicitly. If it blocks spawning, options are:
- MCP server spawning may use a separate code path from exec (likely — MCP is infrastructure, not agent action)
- If blocked: change to `"exec": { "security": "prompt" }` or investigate an exec allowlist

**Changes:**
- `src/handlers/mcp-server.ts` — add `initialize` + notification handling (Phase 0)
- `container/mcp-bridge.js` — add notification suppression (Phase 0)
- `container/config/.openclaw/openclaw.json` — add `mcp.servers` block
- `openclaw.json` — add same block (reference sync)
- Rebuild container image + deploy Worker + deploy container

**Data flow:**
```
OpenClaw → initialize → bridge → Worker → { capabilities: { tools: {} } } → bridge → OpenClaw
OpenClaw → tools/list → bridge → Worker → { tools: [...all registered...] } → bridge → OpenClaw
OpenClaw → tools/call → bridge → Worker → security pipeline → tool exec → bridge → OpenClaw
```

**Pass/fail criteria:**

| Step | Method | Pass |
|------|--------|------|
| Config parse | Container starts | Non-zero stdout, no crash |
| Bridge spawned | Container logs | `mcp-bridge.js` process running (not blocked by exec.security) |
| MCP handshake | Container logs | `initialize` succeeds, server connected |
| Tool discovery | Container logs | `tools/list` returns all registered tools |
| Tool execution | Telegram: "search for Cloudflare Workers" | `brave_search` called, results in response |
| Schema compat | Verify tool schemas | `inputSchema` field naming matches OpenClaw's expectation (camelCase vs snake_case) |
| Audit trail | D1 audit_log | Tool call logged with session ID, hash chain intact |
| Credential isolation | Container logs + response | No API keys or tokens in output |

**Failure modes → proceed to Phase 2:**
- Config parse failure (0-byte output, container crashes)
- Config parses but tools don't connect (issue #39225)
- `exec.security: "deny"` blocks bridge spawning and cannot be resolved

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
| Tool listing | `mcporter list moltworker` | All registered tools listed |
| Skill invocation | Telegram message triggering tool | OpenClaw uses skill → mcporter → Worker |
| Same security checks | D1 audit + credential filter | Same pass criteria as Phase 1 |

**Caveat:** Phase 2 config format and CLI commands (`mcporter daemon start`, `mcporter list`, `mcporter call`) are based on mcporter documentation as of 2026-03-23 and must be verified against the installed version at implementation time. The `${MCP_SERVER_URL}` env var interpolation in `mcporter.json` is assumed — verify mcporter supports this.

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

## Rollback Plan

If any phase breaks production (OpenClaw crashes, container never writes a response, Telegram users get no replies):

1. **Revert the `mcp.servers` block** from `container/config/.openclaw/openclaw.json`
2. Rebuild container image and deploy
3. Container reverts to toolless operation (current production state)
4. Worker-side `initialize` handler is harmless — no need to revert (unused if no MCP client connects)

## Out of Scope

- New tools
- HITL confirmation flow (separate backlog item)
- Telegram webhook changes
- Security pipeline changes (existing pipeline handles all MCP calls)

## Implementation Sequence

1. **Branch:** `feature/MW-mcp-tool-integration`
2. **Phase 0:** Worker MCP protocol compliance (`initialize`, notifications, graceful unknown-method handling) + bridge notification suppression + tests
3. **Phase 1:** Config change → rebuild → deploy Worker + container → smoke test
4. **Phase 2 (if needed):** Dockerfile + entrypoint + mcporter config + skill → rebuild → deploy → smoke test
5. **Config reconciliation:** Investigate `allow`/`fs.workspaceOnly` independently
6. **Update BACKLOG.md:** Mark MCP integration complete, update CLAUDE.md conventions

## Branch

`feature/MW-mcp-tool-integration`
