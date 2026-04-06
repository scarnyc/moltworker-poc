# Security Audit Report -- 2026-04-06

## Scope

Full invariant-by-invariant audit of all 13 security invariants defined in `CLAUDE.md`.
Covers `src/security/`, `src/middleware/`, `src/handlers/mcp-server.ts`, `src/handlers/llm-proxy.ts`,
container entrypoint, and Cloudflare infrastructure bindings.

## Invariant Status

| # | Invariant | Status | Notes |
|---|-----------|--------|-------|
| 1 | No credentials in agent-visible output | PASS (partial) | `credential-filter.ts` strips regex + entropy-based patterns. **Known gap**: streaming responses bypass `filterCredentials()` -- see Known Risks. |
| 2 | All tool calls audited | PASS (improved) | `AuditLogger` with SHA-256 hash chain in D1. **Fixed this audit**: Zod validation failures in `mcp-server.ts` now emit diagnostic audit entries before early return. Previously invisible in D1. |
| 3 | Blocked tool categories enforced | PASS | Three-tier policy engine (`tool-policy.ts`) with deny/ask/allow + conditional rules. Unknown tools default to `deny` (fail-closed). |
| 4 | Memory size caps | PASS | `memory-caps.ts` enforces 256KB/entry, 10MB/session. Applied on R2/KV write paths. |
| 5 | No credentials in memory | PASS | Credential scan runs before R2/KV persistence in memory handlers. |
| 6 | Policy frozen at startup | PASS | `policy-freeze.ts` uses `Object.freeze()` -- first freeze wins, subsequent calls are no-ops. |
| 7 | Tamper-evident audit | PASS | SHA-256 hash chain in `audit-logger.ts`. D1 `batch()` for atomic read-prev + insert. |
| 8 | SSRF blocked | PASS | `ssrf-guard.ts` blocks private IPs, localhost, metadata endpoints. `network-policy.ts` adds domain allowlist + exfiltration blocklist. `validateEgressUrl()` required before all `fetch()`. |
| 9 | Per-session rate limiting | PASS (partial) | `rate-limiter.ts` provides in-memory sliding window. **Known gap**: ephemeral -- resets on isolate recycle. AI Gateway is the durable primary control. |
| 10 | PII scrubbed from outbound | PASS | `pii-filter.ts` redacts SSN and phone patterns. Emails intentionally excluded (needed for Gmail/Calendar results). |
| 11 | Loop guard | PASS | `loop-guard.ts` tracks SHA-256 fingerprints of identical calls. Warn at 3, block at 5. Container `defaultSleepAfter: 10m` bounds total execution. |
| 12 | Path whitelist | PASS | `path-whitelist.ts` restricts to `/root/.openclaw/`, `/root/skills/`, `/root/.sessions/`, `/tmp/`. Traversal attacks normalized. |
| 13 | Tool results scanned for injection | PASS | `scanToolResult()` in `prompt-injection.ts` scans MCP results before delivery. Type guard (`typeof === "string"`) at call site prevents crash on array content. |

## Cloudflare Infrastructure Findings

| Area | Finding | Severity | Status |
|------|---------|----------|--------|
| Browser-facing routes | No security headers (CSP, X-Frame-Options) on `/board*` and `/control/*` | Medium | **Fixed** -- `security-headers.ts` middleware added |
| Request body size | No request body size limit on Worker endpoints | Low | **Fixed** -- `bodyLimit({ maxSize: 1MB })` middleware added |
| Zod pre-audit gap | `McpRequestSchema` and `tool.inputSchema` validation failures returned 4xx with zero D1 visibility | Medium | **Fixed** -- diagnostic `mcp_validation_error` audit entries added before early returns |
| Container secrets | Container receives 10 env vars, none are LLM API keys. R2 FUSE credentials scoped to storage only. | Info | Pass -- by design |
| D1 audit integrity | Hash chain present. No Ed25519 signing (documented as evaluate-later). | Low | Acceptable -- hash chain provides tamper evidence for operational scenarios |
| AI Gateway | Rate limiting, logging, caching configured. Model routing via gateway. | Info | Pass |
| CF Access | JWT validation on `/control/*`, `/auth/channel-link`, `/api/admin/*`. Team domain configured. | Info | Pass |

## Remediations Applied (This Audit)

1. **Security headers middleware** (`src/middleware/security-headers.ts`): CSP, X-Frame-Options DENY, X-Content-Type-Options nosniff, Referrer-Policy on all browser-facing routes.

2. **Request body size limit** (`hono/body-limit`): 1MB global limit on all routes. Defense-in-depth against oversized payloads.

3. **Zod-before-audit fix** (`src/handlers/mcp-server.ts`): Both `McpRequestSchema.safeParse` and `tool.inputSchema.safeParse` failure paths now create an `AuditLogger` instance and write a diagnostic `mcp_validation_error` entry before returning 4xx. Uses `logBestEffort` to avoid blocking on audit failure.

4. **Test coverage** (`test/unit/security-headers.test.ts`): 8 tests covering CSP, X-Frame-Options, X-Content-Type-Options, Referrer-Policy on board routes, control routes, board sub-routes, and verifying non-board routes are unaffected.

## Known Risks (Documented, Not Fixed)

### 1. Streaming credential filter gap (Invariant #1)

**Risk**: `llm-proxy.ts` bypasses `normalizeResponse()` (and therefore `filterCredentials()`) for all streaming requests (`body.stream === true`). Non-OpenAI providers (Anthropic, Google) get raw SSE passthrough.

**Current mitigation**: Streaming is forced to `stream:false` with SSE wrapper for non-OpenAI providers. OpenAI streaming passes through AI Gateway which has its own controls.

**Residual risk**: If a future provider change re-enables raw streaming, credentials in LLM responses could reach the container unfiltered.

**Recommendation**: Implement TransformStream-based SSE normalization that applies `filterCredentials()` per-chunk.

### 2. Ephemeral rate limiter (Invariant #9)

**Risk**: `SessionRateLimiter` is in-memory -- state resets when the Worker isolate is recycled (typically every few minutes under low traffic).

**Current mitigation**: AI Gateway provides durable rate limiting as the primary control. In-memory limiter catches within-invocation bursts.

**Residual risk**: A determined attacker could exploit isolate recycling to reset rate limits between bursts.

**Recommendation**: Migrate to KV-backed sliding window if abuse is observed. Accept eventual consistency.

### 3. CSP unsafe-inline (partial mitigation)

**Risk**: `board-html.ts` is a single-file inline application -- all JavaScript is embedded in the HTML response. This requires `script-src 'unsafe-inline'` in the CSP, which weakens XSS protection.

**Current mitigation**: Board routes are behind `boardAuth()` (cookie + token auth). Control routes require CF Access JWT + cookie auth. Attack surface is limited to authenticated users.

**Recommendation**: Refactor board-html.ts to external script files and switch to nonce-based CSP when warranted.

### 4. Container-local tools outside Worker policy engine

**Risk**: `container_shell` and `container_git` are governed by `container/local-tools.js` allowlists, not `src/security/tool-policy.ts`. A container escape could bypass Worker-side controls.

**Current mitigation**: Container has `exec.security: "deny"` in openclaw.json. `container_shell` has its own allowlist. `container_git` is tiered by `GIT_ACCESS_TIER`. Both audit to Worker via POST `/api/sandbox/audit`. Credential patterns in `local-tools.js` are kept in sync with `credential-patterns.ts`.

**Residual risk**: Sync drift between Worker and container-side security patterns.

## Summary

13/13 invariants have active implementations. Three have documented partial gaps (streaming filter, ephemeral rate limiter, CSP unsafe-inline) with compensating controls in place. No critical or high-severity unmitigated findings.
