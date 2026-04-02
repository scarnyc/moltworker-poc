# Crawl4AI + Browserbase Integration Design

**JIRA:** MOL-11 (focused scope — Studio: MOL-93, Multi-agent: MOL-94)
**Date:** 2026-04-02
**Status:** Spike verified, design approved

## Context

The moltworker agent has 7 browser tools using Cloudflare Browser Rendering (ephemeral sessions, no anti-detection). For tasks requiring stealth browsing (anti-bot detection, CAPTCHAs, persistent sessions), we need Browserbase as an alternative browser backend. Crawl4AI provides a mature extraction pipeline (markdown, CSS, regex, LLM) that pairs with Browserbase via CDP.

**Spike verified (2026-04-02):**
- Crawl4AI 0.8.6 connects to Browserbase via `BrowserConfig(cdp_url=...)` — no local Chromium needed
- Markdown, CSS selector, and regex extraction modes all work
- Session setup overhead: ~2.5s (WebSocket handshake)
- Dependency footprint: ~680MB (macOS arm64; will measure on Linux amd64 during implementation)
- RegexExtractionStrategy API: 0.8.x uses `custom={"label": "pattern"}` dict, not positional `pattern=` string

## Architecture

### Tool Model: Container-Local with Worker HITL

Follows the established `container_openclaw_cli` pattern:

```
Agent calls container_web_crawl → local-tools.js
  │
  ├─ Validate URL format (no private IPs, no exfiltration domains)
  ├─ POST /api/sandbox/webcrawl/request-approval → Worker
  │   ├─ Full SSRF validation (validateBrowserUrl)
  │   ├─ Audit log in D1
  │   └─ Telegram approval message to Chief
  ├─ Poll GET /api/sandbox/webcrawl/check-approval (2s interval, 65s max)
  │
  ▼ On approval:
  ├─ execFile("python3", ["/root/crawl4ai-runner.py"]) with JSON on stdin
  │   ├─ Crawl4AI connects to Browserbase CDP
  │   ├─ Navigates URL, extracts content per mode
  │   └─ Returns JSON on stdout
  ├─ Scan result for prompt injection (12 patterns)
  ├─ Filter credentials (13 patterns)
  ├─ Truncate to 256KB
  └─ Return to agent via MCP bridge → Worker security pipeline
```

### Credential Model

`BROWSERBASE_API_KEY` and `BROWSERBASE_PROJECT_ID` injected as container env vars — same trust model as `TIGRIS_ACCESS_KEY`/`TIGRIS_SECRET_KEY` for R2 FUSE. Container has internet access but no LLM keys.

### Security Pipeline (Both Layers)

**Container-side (local-tools.js):**
1. URL format validation (reject private IPs, exfiltration domains)
2. HITL approval via Worker endpoint
3. Audit POST to `/api/sandbox/audit` before and after execution
4. Prompt injection scan on crawled content (12 patterns)
5. Credential filter on output (13 patterns, including `bb_live_*`)
6. Output truncation (256KB cap)

**Worker-side (MCP bridge → mcp-server.ts):**
7. Credential filter (single source of truth)
8. PII scrub (SSN, phone, email patterns)
9. Injection scan (redundant layer)
10. Output cap (512KB MCP pipeline limit)

### Invariant Compliance

| # | Invariant | How |
|---|-----------|-----|
| 1 | No credentials in output | Credential filter (container + Worker) strips `bb_live_*` |
| 2 | All calls audited | Audit POST before/after execution |
| 3 | Tool categories enforced | HITL approval (ask-tier) |
| 8 | SSRF blocked | Worker validates URL before approving |
| 9 | Rate limited | Per-session rate limiter in Worker |
| 11 | Loop guard | Same-URL repeated crawl detection |
| 13 | Results scanned | Injection patterns checked on crawled content |

## Components

### 1. Container: `crawl4ai-runner.py`

Standalone Python script invoked by `local-tools.js` via `execFile`. No Node.js imports.

**Input (stdin JSON):**
```json
{
  "url": "https://example.com",
  "mode": "markdown",
  "css_schema": null,
  "regex_patterns": null,
  "wait_for": null,
  "page_timeout_ms": 30000
}
```

**Output (stdout JSON):**
```json
{
  "success": true,
  "content": "# Page Title\n\nContent here...",
  "metadata": {
    "url": "https://example.com",
    "mode": "markdown",
    "content_length": 1234,
    "crawl_time_ms": 1820,
    "html_length": 45000
  },
  "error": null
}
```

**Extraction modes:**
- `markdown` (default): `result.markdown` — clean HTML-to-markdown
- `css_selector`: `JsonCssExtractionStrategy(schema)` — structured JSON via CSS
- `regex`: `RegexExtractionStrategy(custom={"label": "pattern"})` — pattern matching
- `llm`: `LLMExtractionStrategy(provider, instruction)` — LLM-based semantic extraction. Routes through Worker LLM proxy: `OPENAI_API_KEY=SANDBOX_AUTH_TOKEN`, `OPENAI_API_BASE=${WORKER_URL}/api/llm/proxy`. LiteLLM provider format: `"openai/gpt-4o-mini"`. Container env already has both vars.

**Error handling:**
- Always outputs valid JSON, even on failure
- Catches all exceptions, includes error type and message
- Timeout: 120s process timeout (set by local-tools.js `execFile`)

### 2. Container: `local-tools.js` additions

New tool definition: `CONTAINER_WEB_CRAWL_TOOL`

```javascript
const CONTAINER_WEB_CRAWL_TOOL = {
  name: "container_web_crawl",
  description: "Crawl a web page using Crawl4AI with Browserbase anti-detection browsing. " +
    "Supports extraction modes: markdown (default), css_selector, regex, llm. " +
    "Requires human approval via Telegram.",
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string", description: "URL to crawl" },
      mode: {
        type: "string",
        enum: ["markdown", "css_selector", "regex", "llm"],
        description: "Extraction mode (default: markdown)"
      },
      css_schema: {
        type: "object",
        description: "For css_selector mode: { name, baseSelector, fields: [{name, selector, type, attribute?}] }"
      },
      regex_patterns: {
        type: "object",
        description: "For regex mode: { label: pattern } dict"
      },
      llm_instruction: {
        type: "string",
        description: "For llm mode: extraction instruction"
      },
      wait_for: {
        type: "string",
        description: "CSS selector to wait for before extraction"
      }
    },
    required: ["url"]
  }
};
```

**Execution constants:**
- `CRAWL_EXEC_TIMEOUT_MS = 120_000` (120s — page load + extraction + Browserbase session)
- `CRAWL_MAX_OUTPUT_BYTES = 262_144` (256KB — same as openclaw CLI)
- `CRAWL_POLL_INTERVAL_MS = 2_000` (same as openclaw CLI)
- `CRAWL_MAX_POLL_MS = 65_000` (same as openclaw CLI)

**URL validation (container-side, pre-approval):**
- Reject URLs matching SSRF patterns (localhost, 10.x, 172.16-31.x, 192.168.x, 169.254.x, metadata)
- Reject exfiltration domains (ngrok, requestbin, webhook.site, pipedream, burpcollaborator)
- Must start with `http://` or `https://`

### 3. Worker: Approval Endpoints

New handler: `src/handlers/webcrawl-approval.ts`

Following the exact pattern of `src/handlers/openclaw-approval.ts`:

**POST `/api/sandbox/webcrawl/request-approval`**
- Zod schema: `{ url: z.string().url(), sessionId: z.string(), mode: z.string().optional() }`
- Validates URL via `validateBrowserUrl()` (SSRF check from `network-policy.ts`)
- Audits request in D1
- Creates confirmation via `requestConfirmation()` (sends Telegram message with Approve/Deny)
- Returns `{ id: "conf-..." }`

**GET `/api/sandbox/webcrawl/check-approval`**
- Query param: `id=conf-...`
- Returns `{ status: "approved" | "denied" | "pending" }`

### 4. Dockerfile Changes

```dockerfile
# After OpenClaw install, before COPY commands:
RUN pip3 install --break-system-packages "crawl4ai>=0.8.6" \
    && PLAYWRIGHT_BROWSERS_PATH=0 python3 -c "import crawl4ai; print('crawl4ai ok')"

# Copy the runner script
COPY crawl4ai-runner.py /root/crawl4ai-runner.py
```

`PLAYWRIGHT_BROWSERS_PATH=0` prevents browser binary auto-download. The `--break-system-packages` flag is needed on bookworm (PEP 668 externally managed environments).

### 5. Container Env Vars

Add to `OpenClawContainerEnv` in `src/types.ts`:
```typescript
BROWSERBASE_API_KEY?: string;
BROWSERBASE_PROJECT_ID?: string;
```

Add to all 3 `containerEnv` construction sites (grep for `containerEnv.*OpenClawContainerEnv`):
- `src/handlers/telegram-delegation.ts`
- `src/handlers/scheduled.ts` (x2)

Add to Wrangler secrets: `wrangler secret put BROWSERBASE_API_KEY`, `wrangler secret put BROWSERBASE_PROJECT_ID`.

### 6. Tool Policy

In `src/security/tool-policy.ts`, add `container_web_crawl` to `DEFAULT_TOOL_POLICY`:
```typescript
container_web_crawl: {
  approval: "ask",
  owasp: "web-browse",
  conditionalRules: [/* SSRF patterns on url field */],
},
```

Note: This is for Telegram HITL formatting only — the actual policy enforcement happens in the container's `local-tools.js` (same pattern as `container_openclaw_cli`).

### 7. Workspace Documentation

Update `workspace/tools/browser.md` and `workspace/TOOLS.md` to document `container_web_crawl` tool with examples of each extraction mode.

### 8. Test Assertions to Update

Per CLAUDE.md gotcha:
- `TOOL_REGISTRY` size in `owasp-assessment.test.ts` — does NOT change (container-local tool, not in Worker registry)
- `DEFAULT_TOOL_POLICY` size in `browser-tools.test.ts` — increment by 1 (new policy entry for Telegram formatting)

## Files to Create/Modify

| File | Action | Purpose |
|------|--------|---------|
| `container/crawl4ai-runner.py` | **Create** | Python crawl4ai wrapper script |
| `container/local-tools.js` | **Modify** | Add container_web_crawl tool definition + handler |
| `container/Dockerfile` | **Modify** | Add pip install crawl4ai + COPY runner script |
| `src/handlers/webcrawl-approval.ts` | **Create** | Worker HITL approval endpoints |
| `src/handlers/worker.ts` | **Modify** | Register approval routes |
| `src/security/tool-policy.ts` | **Modify** | Add container_web_crawl policy entry |
| `src/types.ts` | **Modify** | Add BROWSERBASE env vars to OpenClawContainerEnv |
| `src/handlers/telegram-delegation.ts` | **Modify** | Pass BROWSERBASE env vars to container |
| `src/handlers/scheduled.ts` | **Modify** | Pass BROWSERBASE env vars to container (2 sites) |
| `workspace/tools/browser.md` | **Modify** | Document container_web_crawl |
| `workspace/TOOLS.md` | **Modify** | Add container_web_crawl to tool list |
| `test/unit/local-tools.test.ts` | **Modify** | Add container_web_crawl tests |
| `test/unit/webcrawl-approval.test.ts` | **Create** | Approval endpoint tests |
| `test/unit/browser-tools.test.ts` | **Modify** | Update DEFAULT_TOOL_POLICY count assertion |

## Testing Strategy

### Unit Tests
1. `local-tools.test.ts`: URL validation (SSRF rejection, valid URLs), tool definition schema, handler routing
2. `webcrawl-approval.test.ts`: Request validation, URL SSRF check, approval flow (approve/deny/timeout)
3. `browser-tools.test.ts`: Policy count assertion update

### Integration Tests
1. Container WebSocket connectivity to Browserbase (Step 4 from spike)
2. End-to-end: send Telegram message requesting crawl → approve → verify result
3. Security: verify credential filtering strips `bb_live_*` from crawl results
4. Security: verify injection patterns flagged in crawled content

### Manual Verification
1. Deploy container with crawl4ai, trigger a crawl via Telegram
2. Verify Axiom traces show the crawl lifecycle
3. Verify D1 audit log captures the request and result

## Risks and Mitigations

| Risk | Likelihood | Impact | Mitigation |
|------|-----------|--------|------------|
| Container image size (680MB+ added) | High | Medium | Accept for now; optimize in follow-up MOL task |
| WSS blocked from CF Container | Low | High | Fallback: Browserbase REST API instead of CDP |
| Crawl4AI API breaks on update | Medium | Medium | Pin exact version (0.8.6); update deliberately |
| LLM extraction routing through proxy | Medium | Low | Test during integration; use `OPENAI_API_BASE` |

## Follow-up Tasks

- **MOL-95**: Slim crawl4ai container install (drop scipy, alphashape, nltk if unused)
- **MOL-93**: OpenClaw Studio dashboard integration
- **MOL-94**: Multi-agent coordination + OpenClaw version upgrade
