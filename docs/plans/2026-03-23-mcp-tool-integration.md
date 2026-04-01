# MCP Tool Integration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Enable OpenClaw in the container to discover and call the Worker's MCP tools via the existing stdio bridge, completing the decoupled agent loop ↔ tool execution architecture.

**Architecture:** Phase 0 adds MCP protocol compliance to the Worker (initialize handshake, notification handling). Phase 1 adds the `mcp.servers` config block to OpenClaw's config so it spawns the stdio bridge. Phase 2 (mcporter fallback) only runs if Phase 1 fails.

**Tech Stack:** TypeScript (Hono), Vitest, Zod, Node.js (bridge), OpenClaw config JSON

**Spec:** `docs/superpowers/specs/2026-03-23-mcp-tool-integration-design.md`

---

## File Map

### Phase 0 — Worker MCP Protocol Compliance

| Action | File | Responsibility |
|--------|------|---------------|
| Modify | `src/handlers/mcp-server.ts:117-184` | Add `initialize` handler, make `id` optional for notifications, change unknown method HTTP status from 404 to 200 |
| Modify | `container/mcp-bridge.js` | Suppress stdout for notifications (messages with no `id`) |
| Modify | `test/unit/mcp-server.test.ts` | Add tests for `initialize`, notifications, unknown method status code |
| Create | `test/unit/mcp-bridge.test.ts` | Unit tests for bridge notification suppression |

### Phase 1 — `mcp.servers` Config Fix

| Action | File | Responsibility |
|--------|------|---------------|
| Modify | `container/config/.openclaw/openclaw.json` | Add `mcp.servers` block (deployed config) |
| Modify | `openclaw.json` | Add same `mcp.servers` block (reference sync) |

---

## Phase 0: Worker MCP Protocol Compliance

> **Note on line references:** All line numbers reference the unmodified files at the start of Phase 0. Each task shifts line numbers for subsequent tasks. Use the contextual anchors (surrounding code) rather than exact line numbers when applying changes.

### Task 1: Make `id` optional and handle notifications (204 No Content)

MCP notifications (like `notifications/initialized`) have no `id` field per JSON-RPC 2.0. The current schema requires `id`, which rejects notifications with 400. Additionally, notifications must not receive a response — the Worker should return HTTP 204 No Content.

This task combines the schema change and notification handling because they're tightly coupled: the schema change only exists to support notifications, and testing them separately creates a test regression (Task 1 test would expect 200, Task 3 would change it to 204).

**Files:**
- Modify: `src/handlers/mcp-server.ts` (schema at line 119, notification guard after line 166)
- Test: `test/unit/mcp-server.test.ts`

- [ ] **Step 1: Write the failing tests**

Add to `test/unit/mcp-server.test.ts` after the existing "unknown method" test block (~line 491):

```typescript
// --- MCP protocol lifecycle ---

it("does not reject notifications missing id field (schema accepts optional id)", async () => {
	const app = createTestApp();
	const res = await app.request(
		new Request("http://localhost/api/mcp", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer valid-sandbox-token",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				method: "notifications/initialized",
			}),
		}),
		undefined,
		testEnv,
	);

	// Must NOT be 400 (schema rejection) — should be 204 (notification accepted)
	expect(res.status).not.toBe(400);
	expect(res.status).toBe(204);
});

it("returns 204 No Content for notifications/initialized (no id)", async () => {
	const app = createTestApp();
	const res = await app.request(
		new Request("http://localhost/api/mcp", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer valid-sandbox-token",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				method: "notifications/initialized",
			}),
		}),
		undefined,
		testEnv,
	);

	expect(res.status).toBe(204);
	const text = await res.text();
	expect(text).toBe("");
});

it("returns 204 for any notification (method without id)", async () => {
	const app = createTestApp();
	const res = await app.request(
		new Request("http://localhost/api/mcp", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer valid-sandbox-token",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				method: "notifications/cancelled",
				params: { requestId: "123", reason: "timeout" },
			}),
		}),
		undefined,
		testEnv,
	);

	expect(res.status).toBe(204);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm test -- test/unit/mcp-server.test.ts -t "notifications"`
Expected: FAIL — 400 because `id` is required in schema

- [ ] **Step 3: Make `id` optional in McpRequestSchema**

In `src/handlers/mcp-server.ts`, find the `McpRequestSchema` (line 117-122). Change line 119:

From: `id: z.union([z.string(), z.number()]),`
To: `id: z.union([z.string(), z.number()]).optional(),`

- [ ] **Step 4: Add notification guard after request parsing**

In `src/handlers/mcp-server.ts`, after `const request: McpRequest = parsed.data;` (line 166) and before the method routing (`if (request.method === "tools/list")`), add:

```typescript
// JSON-RPC 2.0 notifications have no id — acknowledge silently (no response body)
if (request.id === undefined) {
	return new Response(null, { status: 204 });
}
```

- [ ] **Step 5: Run tests to verify they pass**

Run: `pnpm test -- test/unit/mcp-server.test.ts -t "notifications"`
Expected: PASS — all three notification tests green

- [ ] **Step 6: Run full MCP server tests for regressions**

Run: `pnpm test -- test/unit/mcp-server.test.ts`
Expected: All existing tests pass (they all send `id: 1`, so the notification guard doesn't affect them)

- [ ] **Step 7: Commit**

```bash
git add src/handlers/mcp-server.ts test/unit/mcp-server.test.ts
git commit -m "feat: support MCP notifications — optional id + 204 No Content"
```

---

### Task 2: Add `initialize` method handler

**Depends on:** Task 1 (notification guard must be in place, or `initialize` requests without `id` would 204 instead of routing to the handler. In practice, `initialize` always has an `id`, but the guard must exist first for correct ordering.)

The MCP protocol requires an `initialize` handshake before `tools/list` or `tools/call`. OpenClaw's MCP client sends this as its first message. The Worker must respond with protocol version and capabilities.

**Files:**
- Modify: `src/handlers/mcp-server.ts` (method routing block — after the notification guard added in Task 1, before `if (request.method === "tools/list")`)
- Test: `test/unit/mcp-server.test.ts`

- [ ] **Step 1: Write the failing test**

Add to `test/unit/mcp-server.test.ts` inside the `describe("MCP Server Handler")` block:

```typescript
// --- initialize handshake ---

it("responds to initialize with protocol version and capabilities", async () => {
	const app = createTestApp();
	const res = await app.request(
		mcpRequest("initialize", {
			protocolVersion: "2025-03-26",
			capabilities: {},
			clientInfo: { name: "openclaw", version: "1.0.0" },
		}),
		undefined,
		testEnv,
	);

	expect(res.status).toBe(200);
	const json = (await res.json()) as {
		jsonrpc: string;
		id: number;
		result: {
			protocolVersion: string;
			capabilities: { tools: Record<string, unknown> };
			serverInfo: { name: string; version: string };
		};
	};
	expect(json.jsonrpc).toBe("2.0");
	expect(json.id).toBe(1);
	expect(json.result.protocolVersion).toBe("2025-03-26");
	expect(json.result.capabilities).toHaveProperty("tools");
	expect(json.result.serverInfo.name).toBe("moltworker");
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm test -- test/unit/mcp-server.test.ts -t "responds to initialize"`
Expected: FAIL — returns 200 with "Method not found" error (unknown method handler from current code)

- [ ] **Step 3: Add initialize handler to method router**

In `src/handlers/mcp-server.ts`, add this block **after** the notification guard (from Task 1) and **before** the `if (request.method === "tools/list")` check:

```typescript
// MCP initialize handshake — required before tools/list or tools/call
if (request.method === "initialize") {
	return c.json({
		jsonrpc: "2.0",
		id: request.id,
		result: {
			protocolVersion: "2025-03-26",
			capabilities: { tools: {} },
			serverInfo: { name: "moltworker", version: "1.0.0" },
		},
	});
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm test -- test/unit/mcp-server.test.ts -t "responds to initialize"`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/handlers/mcp-server.ts test/unit/mcp-server.test.ts
git commit -m "feat: add MCP initialize handshake handler"
```

---

### Task 3: Change unknown method from HTTP 404 to HTTP 200

Per JSON-RPC 2.0 convention, method-level errors go in the JSON body; HTTP status stays 200. The current code returns HTTP 404 for unknown methods. MCP clients may interpret HTTP 404 as "endpoint doesn't exist" rather than "method not supported."

**Files:**
- Modify: `src/handlers/mcp-server.ts:177-184`
- Modify: `test/unit/mcp-server.test.ts:484-491`

- [ ] **Step 1: Update the existing test expectation**

In `test/unit/mcp-server.test.ts`, change the test at ~line 484:

```typescript
it("returns JSON-RPC error for unknown method (HTTP 200, not 404)", async () => {
	const app = createTestApp();
	const res = await app.request(mcpRequest("tools/unknown"), undefined, testEnv);

	expect(res.status).toBe(200);
	const json = (await res.json()) as Record<string, unknown>;
	expect(json.error).toMatchObject({ code: -32601, message: "Method not found" });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm test -- test/unit/mcp-server.test.ts -t "returns JSON-RPC error for unknown method"`
Expected: FAIL — currently returns HTTP 404

- [ ] **Step 3: Change HTTP status from 404 to 200**

In `src/handlers/mcp-server.ts`, change the unknown method response (lines 177-184):

From:
```typescript
return c.json(
	{
		jsonrpc: "2.0",
		id: request.id,
		error: { code: -32601, message: "Method not found" },
	},
	404,
);
```

To:
```typescript
return c.json({
	jsonrpc: "2.0",
	id: request.id,
	error: { code: -32601, message: "Method not found" },
});
```

(Remove the `404` second argument — Hono defaults to 200.)

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm test -- test/unit/mcp-server.test.ts -t "returns JSON-RPC error for unknown method"`
Expected: PASS

- [ ] **Step 5: Run full test suite**

Run: `pnpm test -- test/unit/mcp-server.test.ts`
Expected: All pass

- [ ] **Step 6: Commit**

```bash
git add src/handlers/mcp-server.ts test/unit/mcp-server.test.ts
git commit -m "fix: return HTTP 200 (not 404) for unknown MCP methods per JSON-RPC convention"
```

---

### Task 4: Update mcp-bridge.js to suppress stdout for notifications

The bridge currently writes every HTTP response to stdout. For MCP notifications (no `id`), the bridge should forward to the Worker but NOT write a response to stdout — MCP notifications don't expect responses.

**Files:**
- Modify: `container/mcp-bridge.js`
- Create: `test/unit/mcp-bridge.test.ts`

- [ ] **Step 1: Write the test file**

Create `test/unit/mcp-bridge.test.ts`:

```typescript
import { describe, expect, it } from "vitest";

/**
 * Tests for the MCP bridge's notification suppression logic.
 *
 * The bridge is a Node.js script (not a Worker module), so we test
 * the core logic — "should this line produce stdout?" — as a pure function
 * rather than spawning the process.
 *
 * The bridge's contract:
 * - Messages with "id" → forward to Worker, write response to stdout
 * - Messages without "id" (notifications) → forward to Worker, suppress stdout
 */

function isNotification(line: string): boolean {
	try {
		const parsed = JSON.parse(line);
		return parsed.id === undefined || parsed.id === null;
	} catch {
		return false;
	}
}

describe("MCP Bridge — notification detection", () => {
	it("identifies notification (no id field)", () => {
		const notification = JSON.stringify({
			jsonrpc: "2.0",
			method: "notifications/initialized",
		});
		expect(isNotification(notification)).toBe(true);
	});

	it("identifies notification (id is null)", () => {
		const notification = JSON.stringify({
			jsonrpc: "2.0",
			id: null,
			method: "notifications/cancelled",
		});
		expect(isNotification(notification)).toBe(true);
	});

	it("identifies request (has numeric id)", () => {
		const request = JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/list",
		});
		expect(isNotification(request)).toBe(false);
	});

	it("identifies request (has string id)", () => {
		const request = JSON.stringify({
			jsonrpc: "2.0",
			id: "abc-123",
			method: "initialize",
		});
		expect(isNotification(request)).toBe(false);
	});

	it("treats unparseable lines as non-notifications (safe default)", () => {
		expect(isNotification("not json")).toBe(false);
		expect(isNotification("")).toBe(false);
	});
});
```

- [ ] **Step 2: Run test to verify it passes (pure logic, no implementation dependency)**

Run: `pnpm test -- test/unit/mcp-bridge.test.ts`
Expected: PASS — `isNotification` is defined inline in the test

- [ ] **Step 3: Update mcp-bridge.js with notification suppression**

Replace the contents of `container/mcp-bridge.js` with:

```javascript
#!/usr/bin/env node
/**
 * MCP stdio-to-HTTP bridge — forwards JSON-RPC 2.0 from stdin to the Worker's
 * MCP endpoint via HTTP POST, writes responses to stdout.
 *
 * OpenClaw spawns this as a local stdio MCP server. It bridges to the Worker's
 * HTTP MCP endpoint at MCP_SERVER_URL with Bearer auth via SANDBOX_AUTH_TOKEN.
 *
 * Notifications (messages without "id") are forwarded but responses are
 * suppressed — MCP notifications must not receive replies per JSON-RPC 2.0.
 *
 * No dependencies — Node 24 has native fetch and readline.
 */

const readline = require("readline");

const MCP_URL = process.env.MCP_SERVER_URL;
const AUTH_TOKEN = process.env.SANDBOX_AUTH_TOKEN;

if (!MCP_URL || !AUTH_TOKEN) {
	process.stderr.write(
		"mcp-bridge: MCP_SERVER_URL and SANDBOX_AUTH_TOKEN are required\n",
	);
	process.exit(1);
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });

rl.on("line", async (line) => {
	if (!line.trim()) return;

	// Detect notifications (no id) — forward but suppress response
	let isNotification = false;
	try {
		const parsed = JSON.parse(line);
		isNotification = parsed.id === undefined || parsed.id === null;
	} catch {
		// Not valid JSON — forward anyway, let Worker reject it
	}

	try {
		const res = await fetch(MCP_URL, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${AUTH_TOKEN}`,
			},
			body: line,
		});
		// Only write response to stdout for requests (not notifications)
		if (!isNotification) {
			const text = await res.text();
			process.stdout.write(text + "\n");
		}
	} catch (err) {
		// Only send error response for requests (not notifications)
		if (!isNotification) {
			try {
				const parsed = JSON.parse(line);
				process.stdout.write(
					JSON.stringify({
						jsonrpc: "2.0",
						id: parsed.id ?? null,
						error: { code: -32603, message: err.message },
					}) + "\n",
				);
			} catch {
				process.stderr.write(`mcp-bridge: parse error: ${err.message}\n`);
			}
		} else {
			process.stderr.write(`mcp-bridge: notification forward failed: ${err.message}\n`);
		}
	}
});
```

- [ ] **Step 4: Run all Phase 0 tests**

Run: `pnpm test -- test/unit/mcp-server.test.ts test/unit/mcp-bridge.test.ts`
Expected: All pass

- [ ] **Step 5: Commit**

```bash
git add container/mcp-bridge.js test/unit/mcp-bridge.test.ts
git commit -m "feat: suppress bridge stdout for MCP notifications"
```

---

### Task 5: Run full test suite + quality gates

Verify Phase 0 doesn't break anything across the entire codebase.

**Files:** None (verification only)

- [ ] **Step 1: Run full test suite**

Run: `pnpm test`
Expected: All 1054+ tests pass

- [ ] **Step 2: Type check**

Run: `pnpm typecheck`
Expected: No errors

- [ ] **Step 3: Lint**

Run: `pnpm lint`
Expected: No errors

- [ ] **Step 4: Commit (if any format fixes were applied by hooks)**

```bash
git status
# If PostToolUse hook applied formatting:
git add -u && git commit -m "chore: format Phase 0 changes"
```

---

## Phase 1: `mcp.servers` Config Fix

### Task 6: Add `mcp.servers` block to container config

This is the key change — register the stdio bridge as an MCP server in OpenClaw's config. Only the container config is deployed; the root config is for reference.

**Files:**
- Modify: `container/config/.openclaw/openclaw.json:146` (after `"plugins": { "enabled": false },`)
- Modify: `openclaw.json:146` (same location, reference sync)

- [ ] **Step 1: Add mcp.servers to container config**

In `container/config/.openclaw/openclaw.json`, add after the `"plugins"` line (line 144) and before the `"browser"` line (line 145):

```json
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
	},
```

The full sequence around it should read:
```json
	"plugins": { "enabled": false },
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
	},
	"browser": { "enabled": false },
```

- [ ] **Step 2: Validate JSON is valid**

Run: `node -e "JSON.parse(require('fs').readFileSync('container/config/.openclaw/openclaw.json','utf8')); console.log('OK')"`
Expected: `OK`

- [ ] **Step 3: Add same block to root openclaw.json (reference sync)**

Apply the same change to `openclaw.json` at the same location (after `"plugins"`, before `"browser"`).

- [ ] **Step 4: Validate root config JSON**

Run: `node -e "JSON.parse(require('fs').readFileSync('openclaw.json','utf8')); console.log('OK')"`
Expected: `OK`

- [ ] **Step 5: Commit**

```bash
git add container/config/.openclaw/openclaw.json openclaw.json
git commit -m "feat: add mcp.servers config for stdio bridge registration"
```

---

### Task 7: Deploy and smoke test

Build the container, deploy the Worker + container, and verify MCP tools work end-to-end.

**Files:** None (deployment + manual verification)

- [ ] **Step 1: Deploy Worker (includes Phase 0 MCP handler changes)**

Run: `npx wrangler deploy`
Expected: Successful deploy, health endpoint returns `{"status":"ok"}`

- [ ] **Step 2: Verify health**

Run: `curl -s https://moltworker.moltworkers.workers.dev/api/health`
Expected: `{"status":"ok","environment":"production"}`

- [ ] **Step 3: Check container logs for bridge spawning**

After triggering a container spawn (send any message to Telegram bot), check container logs for:
- OpenClaw starts without crashing (non-zero stdout)
- MCP bridge process spawned (`mcp-bridge.js` running)
- No `exec.security` errors blocking the bridge subprocess

**If bridge fails with exec security error:** Change `tools.exec.security` from `"deny"` to `"prompt"` in `container/config/.openclaw/openclaw.json`, re-commit, rebuild, and re-deploy. MCP server spawning likely uses a separate code path from the agent's `exec` tool, but if OpenClaw conflates them, `"prompt"` allows the bridge while still restricting arbitrary shell commands.

- [ ] **Step 4: Trigger a tool call via Telegram**

Send a message that would use a tool (e.g., "search for Cloudflare Workers documentation").

Expected outcomes:
- `initialize` handshake succeeds (check Worker logs for `initialize` request)
- `tools/list` returns all registered tools
- `brave_search` tool called via bridge → Worker → Brave API
- Response returned to OpenClaw → written to R2 → sent via Telegram

- [ ] **Step 5: Verify `inputSchema` field naming compatibility**

Check the `tools/list` response format. The `mcpToolsList()` function in `src/tools/registry.ts` must use `inputSchema` (camelCase) per MCP spec, not `input_schema` (snake_case). If OpenClaw expects a different casing, tool calls will fail silently (tools listed but unusable).

- [ ] **Step 6: Verify audit trail**

Check D1 `audit_log` table for the tool call entry with session ID and hash chain.

- [ ] **Step 7: Check for credential leaks**

Review the Telegram response and container logs — no API keys, tokens, or credential patterns should appear.

- [ ] **Step 8: Document results**

If Phase 1 succeeds:
- Update `docs/BACKLOG.md` — mark MCP integration complete
- Update `CLAUDE.md` — remove the "OpenClaw has NO native MCP client" note, document working config

If Phase 1 fails (OpenClaw crashes or ignores config):
- Document the failure mode in the spec
- Proceed to Phase 2 (mcporter fallback)

- [ ] **Step 9: Commit any doc updates**

```bash
git add docs/BACKLOG.md CLAUDE.md
git commit -m "docs: update MCP integration status after Phase 1 verification"
```

---

## Phase 2: mcporter Fallback (Only If Phase 1 Fails)

> **Gate:** Only proceed if Phase 1 fails. If Phase 1 succeeds, skip Phase 2 entirely.

### Task 8: Install mcporter in container

**Files:**
- Modify: `container/Dockerfile`

- [ ] **Step 1: Add mcporter install to Dockerfile**

After the OpenClaw install line (`RUN npm install -g openclaw`), add:

```dockerfile
# mcporter — MCP runtime for HTTP transport to Worker MCP server
# Fallback for OpenClaw versions that don't support mcp.servers natively
RUN npm install -g mcporter
```

- [ ] **Step 2: Commit**

```bash
git add container/Dockerfile
git commit -m "feat: add mcporter to container image (Phase 2 fallback)"
```

---

### Task 9: Add mcporter config

**Files:**
- Create: `container/config/.mcporter/mcporter.json`
- Modify: `container/Dockerfile`

- [ ] **Step 1: Create mcporter config**

Create `container/config/.mcporter/mcporter.json`:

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

**Note:** Verify mcporter supports `${VAR}` env var interpolation in its config. If not, the entrypoint will need to generate this config at runtime using `envsubst` or a similar tool.

- [ ] **Step 2: Add COPY to Dockerfile**

After the mcp-bridge COPY line, add:

```dockerfile
# mcporter config for HTTP MCP transport
RUN mkdir -p /root/.mcporter
COPY config/.mcporter/mcporter.json /root/.mcporter/mcporter.json
```

- [ ] **Step 3: Commit**

```bash
git add container/config/.mcporter/mcporter.json container/Dockerfile
git commit -m "feat: add mcporter config for Worker MCP endpoint"
```

---

### Task 10: Start mcporter daemon in entrypoint

**Files:**
- Modify: `container/entrypoint.sh`

- [ ] **Step 1: Add mcporter daemon start**

In `container/entrypoint.sh`, after the R2 FUSE `fi` closing the mount block (~line 124) and before the session path setup (`SESSION_DIR=...` at ~line 127), add:

```bash
# ---------------------------------------------------------------------------
# mcporter daemon — keeps HTTP connection to Worker MCP server alive
# Only starts if mcporter is installed (Phase 2 fallback)
# ---------------------------------------------------------------------------
if command -v mcporter &>/dev/null; then
    echo "Starting mcporter daemon..."
    mcporter daemon start &
    MCPORTER_PID=$!
    sleep 1
    if kill -0 "$MCPORTER_PID" 2>/dev/null; then
        echo "  OK mcporter daemon running (PID ${MCPORTER_PID})"
    else
        echo "  WARN mcporter daemon failed to start — tools may not be available" >&2
    fi
fi
```

- [ ] **Step 2: Remove mcp.servers from container config (if Phase 1 was attempted)**

If the `mcp.servers` block was added in Phase 1 and failed, remove it from `container/config/.openclaw/openclaw.json` to avoid the crash.

- [ ] **Step 3: Commit**

```bash
git add container/entrypoint.sh container/config/.openclaw/openclaw.json
git commit -m "feat: start mcporter daemon in container entrypoint"
```

---

### Task 11: Create mcporter tools skill

**Files:**
- Create: skill file to upload to R2 bucket `moltworker-skills/`

- [ ] **Step 1: Create the skill SKILL.md**

Create a local file (to be uploaded to R2) describing the mcporter tools skill. The skill tells OpenClaw how to use `mcporter call` to invoke Worker tools.

The skill content should:
- List available tool categories (Google, Jira, Brave, Telegram, browser, memory, tasks)
- Show the `mcporter call moltworker.<tool_name> '<json_args>'` invocation pattern
- Provide examples for common tools (search, email, calendar)

- [ ] **Step 2: Upload skill to R2**

Upload to `moltworker-skills/mcporter-tools/SKILL.md` via wrangler or setup script.

- [ ] **Step 3: Commit skill source**

```bash
mkdir -p skills/mcporter-tools
# Copy the skill file locally for version control
git add skills/mcporter-tools/SKILL.md
git commit -m "feat: add mcporter tools skill for OpenClaw"
```

---

### Task 12: Phase 2 deploy and smoke test

Same verification as Task 7 but through the mcporter path.

**Files:** None (deployment + manual verification)

- [ ] **Step 1: Rebuild and deploy**

Run: `npx wrangler deploy`

- [ ] **Step 2: Trigger via Telegram and verify**

Same checks as Task 7: tool execution, audit trail, credential isolation.

- [ ] **Step 3: Verify mcporter path**

Run `mcporter list moltworker` inside the container (via logs or exec) to confirm all tools are visible.

- [ ] **Step 4: Document results and update BACKLOG.md**

```bash
git add docs/BACKLOG.md CLAUDE.md
git commit -m "docs: update MCP integration status after Phase 2 verification"
```
