# MOL-93: Control UI — Worker-Managed Persistent Container

## Context

OpenClaw's built-in Control UI is a Vite + Lit SPA served by the gateway on port 18789, communicating via WebSocket. It provides chat, cron management, config editing, skills, approvals, and live logs. The first attempt to proxy this from ephemeral containers failed — containers live ~60s and die.

**Solution:** The Worker spawns a **named persistent container** on first `/control` access. The container stays alive via WebSocket activity renewal. No KV tracking needed — the name is deterministic.

## Architecture

```
Browser → Worker /control/* → boardAuth() → ControlContainer DO (named: "control")
                                                  │
                                                  ├─ containerFetch(port 18789) → HTTP (SPA assets)
                                                  └─ stub.fetch(switchPort) → WebSocket (gateway comms)
```

## Design

### 1. Named Container DO

Replace ephemeral `newUniqueId()` with a named container for the control UI:

```typescript
// Deterministic — same DO instance every time
const id = env.CONTAINERS.idFromName("control");
const stub = env.CONTAINERS.get(id);
```

- No KV tracking needed (name-based addressing)
- DO persists across requests — container stays running as long as there's activity
- `sleepAfter: "10m"` still applies — container sleeps if no WebSocket/HTTP traffic for 10min
- WebSocket traffic from the dashboard naturally renews activity

### 2. Gateway Config Changes (`openclaw.json`)

```json
{
  "gateway": {
    "controlUi": {
      "enabled": true,
      "basePath": "/control/"
    },
    "auth": {
      "mode": "trusted-proxy"
    },
    "bind": "loopback"
  }
}
```

- **`basePath: "/control/"`** — gateway serves SPA assets and WebSocket under `/control/`, matching the Worker route prefix. No path rewriting or `<base href>` injection needed.
- **`auth.mode: "trusted-proxy"`** — Worker handles auth; gateway trusts forwarded identity headers. Bypasses device pairing requirement.
- **`bind: "loopback"`** — stays secure; `getTcpPort` connects via internal plumbing.

### 3. Proxy Handler Changes

Update `control-proxy.ts`:

1. **Remove KV lookup** — use `env.CONTAINERS.idFromName("control")` directly
2. **Remove path rewriting** — `basePath: "/control/"` handles it natively
3. **Remove `<base href>` injection** — basePath handles asset resolution
4. **Keep**: auth header stripping, response header allowlist, audit logging
5. **Add**: forward identity header for trusted-proxy auth (e.g., `X-Forwarded-User: operator`)

```typescript
// Simplified flow:
const id = env.CONTAINERS.idFromName("control");
const stub = env.CONTAINERS.get(id);
// No path rewrite — basePath handles /control/* mapping
const resp = await stub.fetch(switchPort(sanitizedReq, 18789));
```

The Container SDK's `fetch()` auto-starts the container if not running and supports WebSocket upgrades. First access may take ~10-15s for container boot.

### 4. Container Start Configuration

The control container needs minimal env vars (no session, no prompt):

```typescript
// Only start() if container isn't already running
// The SDK handles this automatically via stub.fetch()
// But we may need to pass envVars on first start
await stub.start({
  envVars: {
    OPENCLAW_HOME: "/root/.openclaw",
    OPENAI_BASE_URL: `${workerBaseUrl}/api/sandbox/llm`,
    MCP_SERVER_URL: `${workerBaseUrl}/api/mcp`,
    WORKER_URL: workerBaseUrl,
    SANDBOX_AUTH_TOKEN: env.SANDBOX_AUTH_TOKEN,
    OPENAI_API_KEY: env.SANDBOX_AUTH_TOKEN,
  },
  enableInternet: true,
});
```

**Open question:** Does `stub.fetch()` auto-start with envVars, or do we need to call `start()` first? If the latter, the proxy needs a "start if not running" check.

### 5. What Changes vs. Current Code

| Component | Current | New |
|-----------|---------|-----|
| Container lookup | KV get → `idFromString(doId)` | `idFromName("control")` — no KV |
| Path handling | Strip `/control` prefix + `<base href>` inject | Pass through — `basePath` handles it |
| Container lifecycle | Ephemeral (dies with session) | Named (persists, auto-starts on access) |
| Auth to gateway | None (`auth.mode: "none"`) | `trusted-proxy` with identity header |
| KV tracking | Write on spawn, delete on stop | Not needed |
| WebSocket | Theoretically supported | Required — SPA communicates via WS |
| onStop KV cleanup | In `openclaw-do.ts` | Remove (no KV to clean) |

### 6. Security

- Worker auth (`boardAuth`) remains the security boundary
- `trusted-proxy` mode means gateway trusts the Worker's identity assertions
- Auth headers still stripped before forwarding (Invariant #1)
- Response header allowlist still blocks Set-Cookie/Location injection
- `bind: "loopback"` keeps gateway invisible on container network

### 7. Open Questions to Verify

1. Does `stub.fetch()` on a named container auto-start with correct envVars?
2. Does the gateway accept `trusted-proxy` without additional headers config?
3. Does `basePath: "/control/"` work with WebSocket upgrade paths?
4. What is the first-boot time for the control container (~10-15s estimate)?

These should be answered via spike after implementation.

## Files to Modify

- `openclaw.json` + `container/config/.openclaw/openclaw.json` — gateway config
- `src/handlers/control-proxy.ts` — simplify: named container, no KV, no path rewrite
- `src/container/openclaw-do.ts` — remove onStop KV cleanup (no longer needed)
- `src/container/openclaw-container.ts` — remove KV constants (or keep for session tracking)
- `src/handlers/telegram-delegation.ts` — remove KV.put tracking
- `src/handlers/scheduled.ts` — remove KV.put tracking at 2 sites
- `test/unit/control-proxy.test.ts` — update tests for new flow

## Verification

1. Deploy with `controlUi.enabled: true`, `basePath: "/control/"`, `auth.mode: "trusted-proxy"`
2. Hit `/control?token=<TOKEN>` — should see OpenClaw Control UI loading spinner
3. WebSocket connection should establish automatically
4. Verify chat, cron, config panels work
5. Close browser — container should sleep after 10min inactivity
6. Reopen — container auto-starts on next `/control` access
