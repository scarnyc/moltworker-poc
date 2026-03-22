# v.2 Design Spec — Deploy OpenClaw on Moltworker

## Context

v.1 (990 tests, 8 waves) built the entire security boundary: Worker (Hono), 30 MCP tools, 12 security invariants, multi-provider LLM routing (GPT/Claude/Gemini with prompt caching), shared memory (D1+Vectorize), and browser automation. But the agent itself (OpenClaw) has never been configured or run. v.2 is the "make it real" wave — turning infrastructure into a working agent.

**Scope (backlog + critical gaps):**
1. Onboard OpenClaw — config, persona, reasoning, hooks
2. HITL confirmation via ag-ui (25s sync poll + async fallback)
3. Initialize Vectorize index + D1 migration 003
4. Set remaining secrets (ANTHROPIC_API_KEY, GOOGLE_AI_KEY)
5. User guide update

---

## 1. OpenClaw Onboarding

### 1a. openclaw.json — Custom Provider for Multi-Provider Routing

The Worker's LLM proxy (`src/routing/provider-config.ts`) resolves models by name prefix:
- `gpt-*` → OpenAI (bearer auth, prompt_cache_retention=24h)
- `claude-*` → Anthropic (x-api-key, cache_control ephemeral)
- `gemini-*` → Google (query-param, implicit caching)

OpenClaw must route ALL models through the Worker proxy (not its own provider system). Define a custom `moltworker` provider:

```json5
{
  models: {
    mode: "merge",
    providers: {
      "moltworker": {
        baseUrl: "${OPENAI_BASE_URL}",
        apiKey: "placeholder",
        api: "openai-completions",
        models: [
          // Primary — OpenAI (reasoning via reasoning.effort)
          { id: "gpt-5.4", name: "GPT 5.4", reasoning: true, contextWindow: 200000, maxTokens: 32768 },
          // Fallback 1 — Anthropic (adaptive thinking via thinking.type + output_config.effort)
          { id: "claude-opus-4-6", name: "Claude Opus 4.6", reasoning: true, contextWindow: 200000, maxTokens: 16384 },
          // Fallback 2 — Google (thinking via thinkingConfig.thinkingLevel)
          { id: "gemini-3.1-flash-lite", name: "Gemini 3.1 Flash Lite", reasoning: true, contextWindow: 200000, maxTokens: 8192 }
        ]
      }
    }
  },

  agents: {
    defaults: {
      workspace: "/root/.openclaw/workspace",
      userTimezone: "America/New_York",
      timeFormat: "12",
      imageMaxDimensionPx: 1200,

      model: {
        primary: "moltworker/gpt-5.4",
        fallbacks: ["moltworker/claude-opus-4-6", "moltworker/gemini-3.1-flash-lite"]
      },

      // Reasoning — adaptive: OC scales thinking effort per task
      thinkingDefault: "adaptive",
      verboseDefault: "off",
      elevatedDefault: "off",
      timeoutSeconds: 300,

      identity: {
        name: "Achilles",
        theme: "security-aware chief of staff",
        emoji: "🏛️"
      },

      heartbeat: {
        every: "30m",
        target: "none",
        lightContext: true,
        isolatedSession: true,
        ackMaxChars: 300,
        prompt: "Read HEARTBEAT.md. Check pending tasks, calendar, and inbox highlights. If nothing urgent, reply HEARTBEAT_OK."
      },

      compaction: {
        mode: "safeguard",
        postCompactionSections: ["Session Startup", "Red Lines"],
        memoryFlush: { enabled: true, prompt: "Write any lasting notes to workspace before compaction." }
      },

      contextPruning: { mode: "cache-ttl", ttl: "1h", keepLastAssistants: 3 },
      sandbox: { mode: "off" },
      humanDelay: { mode: "off" }
    }
  },

  channels: {},  // Worker-mediated Telegram (single-receiver constraint)

  session: {
    dmScope: "main",
    reset: { mode: "daily", atHour: 4 },
    maintenance: { mode: "enforce", pruneAfter: "7d", maxEntries: 100 }
  },

  tools: {
    profile: "minimal",
    deny: ["group:automation", "group:runtime", "group:fs", "group:web", "group:ui", "sessions_spawn", "sessions_send"],
    exec: { security: "deny" },
    elevated: { enabled: false },
    loopDetection: {
      enabled: true, historySize: 30, warningThreshold: 3, criticalThreshold: 5,
      globalCircuitBreakerThreshold: 10,
      detectors: { genericRepeat: true, knownPollNoProgress: true, pingPong: true }
    }
  },

  messages: { queue: { mode: "collect", debounceMs: 2000 } },
  hooks: { enabled: true, token: "${SANDBOX_AUTH_TOKEN}", path: "/hooks", mappings: [] },

  logging: {
    level: "info", consoleLevel: "info", consoleStyle: "json",
    redactSensitive: "tools",
    redactPatterns: ["sk-[A-Za-z0-9_-]+", "AIza[A-Za-z0-9_-]+", "xoxb-[A-Za-z0-9-]+", "[A-Za-z0-9+/=]{40,}"]
  },

  diagnostics: { enabled: false },
  skills: { load: { extraDirs: ["/root/skills"] } },
  plugins: { enabled: false },
  browser: { enabled: false },
  discovery: { mdns: { mode: "off" } },

  gateway: {
    mode: "local", port: 18789, bind: "loopback",
    auth: { mode: "none" },
    reload: { mode: "hybrid", debounceMs: 300 },
    channelHealthCheckMinutes: 0,
    controlUi: { enabled: false }
  },

  env: { OPENAI_BASE_URL: "${OPENAI_BASE_URL}", OPENAI_API_KEY: "placeholder" }
}
```

### 1b. Reasoning Strategy

OpenClaw `thinkingDefault: "adaptive"` scales thinking per task complexity. Models flagged `reasoning: true` in the custom provider support thinking. The Worker's transformer layer must pass through reasoning params to each provider.

**Anthropic — Adaptive Thinking (Claude 4.6)**

The correct API for Claude Opus 4.6 and Sonnet 4.6 is **adaptive thinking** (not manual `budget_tokens`, which is deprecated on 4.6 models):

```json
{
  "thinking": { "type": "adaptive" },
  "output_config": { "effort": "low" | "medium" | "high" | "max" }
}
```

Key facts:
- `type: "adaptive"` — model dynamically decides when/how much to think. No `budget_tokens`.
- `effort` is a SEPARATE field in `output_config`, not inside `thinking`. Effort levels: `low` (skip thinking for simple), `medium`, `high` (default, always thinks), `max` (Opus 4.6 only, no constraints).
- **No beta header needed** — adaptive thinking is GA.
- **Interleaved thinking** (thinking between tool calls) is automatic with adaptive mode.
- Response includes `thinking` content blocks: `{ type: "thinking", thinking: "...", signature: "..." }` alongside `text` blocks.
- Manual mode (`type: "enabled"` + `budget_tokens`) still works but is deprecated on 4.6 models.

Changes needed in `src/routing/transformers/anthropic.ts`:
1. **Request passthrough**: Detect `thinking` and `output_config` fields in the OpenAI-format request body. Pass both to the Anthropic request body as-is (they're native Anthropic API fields).
2. **Response normalization**: Handle `thinking` content blocks in addition to `text` blocks. Options: (a) strip thinking blocks and return only text in OpenAI format, or (b) include thinking as a prefixed section. Recommend (a) — strip for simplicity since OpenClaw handles reasoning display.
3. **No header changes needed** — existing `anthropic-version: 2023-06-01` and `anthropic-beta: prompt-caching-2024-07-31` are sufficient. No additional beta header for adaptive thinking.

**OpenAI — GPT 5.4 and Reasoning Models (o1, o3, o4)**

GPT 5.4 supports reasoning via `reasoning: { effort }` parameter:
- Effort levels: `none` (default for GPT 5.4), `minimal`, `low`, `medium`, `high`, `xhigh`
- GPT 5.4 defaults to `none` — reasoning is opt-in, not automatic
- Reasoning tokens are invisible but billed as output tokens
- Uses Responses API; also supported on Chat Completions

Changes needed in `src/routing/transformers/openai.ts`:
- Pass through `reasoning` field from request body (currently passes through as unknown field — verify with test)
- No header changes needed

**Google — Gemini 3.x Flash / Flash-Lite**

Gemini 3 models support thinking via `thinkingConfig: { thinkingLevel }`:
- Levels: `minimal` (Flash/Flash-Lite only), `low`, `medium`, `high` (default)
- Goes in `generationConfig.thinkingConfig`
- Gemini 2.5 models use `thinkingBudget` (token count) instead

Changes needed in `src/routing/transformers/google.ts`:
- If request contains `reasoning: { effort }` (OpenAI format), map to Gemini's `thinkingConfig`:
  - `none`/`minimal` → `thinkingLevel: "minimal"`
  - `low` → `thinkingLevel: "low"`
  - `medium` → `thinkingLevel: "medium"`
  - `high`/`xhigh`/`max` → `thinkingLevel: "high"`
- Include in the `generationConfig` section of the Gemini request body

**Cross-Provider Effort Mapping (Worker Translator)**

OpenClaw sends OpenAI-format requests. The Worker must translate reasoning params per provider:

| OpenAI `reasoning.effort` | Anthropic `output_config.effort` | Gemini `thinkingLevel` |
|--------------------------|--------------------------------|----------------------|
| `none` | (omit thinking) | `minimal` |
| `minimal`/`low` | `low` | `low` |
| `medium` | `medium` | `medium` |
| `high` | `high` | `high` |
| `xhigh`/`max` | `max` (Opus 4.6 only) | `high` |

For Anthropic: always include `thinking: { type: "adaptive" }` when effort is anything other than `none`. For Google: include `thinkingConfig` when effort is anything other than `none`.

### 1c. Persona Files → R2

Upload to `moltworker-workspace` bucket:

| Source | R2 Key |
|--------|--------|
| `persona/SOUL.md` | `workspace/SOUL.md` |
| `persona/AGENTS.md` | `workspace/AGENTS.md` |
| `persona/TOOLS.md` | `workspace/TOOLS.md` |
| `persona/USER.md` | `workspace/USER.md` |
| `persona/IDENTITY.md` | `workspace/IDENTITY.md` |
| `openclaw.json` (new) | `openclaw.json` |
| `HEARTBEAT.md` (new) | `workspace/HEARTBEAT.md` |

Update `scripts/setup-cloudflare.sh` to upload these files.

### 1d. HEARTBEAT.md

```markdown
# HEARTBEAT.md — Briefing Checklist

## Morning (before 9 AM ET)
- Check Gmail for urgent/unread from last 12h
- Check today's calendar — surface conflicts or prep needed
- Check active JIRA tasks — any due today?
- Check Granola for meetings with unread transcripts
- Summarize and send via Telegram

## Ongoing (every 30 min)
- Check for new urgent emails
- Check for calendar conflicts in next 2 hours
- If nothing urgent, reply HEARTBEAT_OK
```

---

## 2. HITL Confirmation via ag-ui

### Architecture (Approach B — 25s sync poll + async fallback)

**Fast path (user taps within 25s):** MCP handler polls D1 every 2s → approved → execute tool → return result. OpenClaw never knows confirmation happened.

**Slow path (still pending after 25s):** Return `{status: "pending_confirmation", confirmation_id, message}`. OpenClaw calls `check_confirmation` tool to poll.

### Changes

| File | Change |
|------|--------|
| `src/handlers/mcp-server.ts` | Add 25s poll loop in "ask" branch; emit ag-ui events to R2 |
| `src/tools/check-confirmation.ts` | **New** — `check_confirmation({confirmation_id})` → D1 query |
| `src/security/tool-policy.ts` | Register `check_confirmation` as auto-approved |
| `src/handlers/mcp-server.ts` | Re-call bypass: skip confirmation for approved `(session_id, tool_name, args_hash)` within 5 min |
| `src/agui/event-types.ts` | Add `STATE_DELTA`, `STEP_STARTED`, `STEP_FINISHED` event types |
| `persona/TOOLS.md` | Add `check_confirmation` docs + HITL slow-path instructions |
| Tests | Poll loop, check_confirmation, re-call bypass, ag-ui events (~30-40 tests) |

### New ag-ui Events

```typescript
// STATE_DELTA — JSON Patch operations on confirmation state
{ type: "STATE_DELTA", delta: [{ op: "replace", path: "/confirmations/0/status", value: "approved" }] }

// STEP_STARTED/STEP_FINISHED — wrap the confirmation wait
{ type: "STEP_STARTED", stepName: "awaiting_confirmation" }
{ type: "STEP_FINISHED", stepName: "awaiting_confirmation" }
```

### Re-call Bypass

When OpenClaw re-calls a tool after approval, MCP server checks D1 for approved confirmation matching `(session_id, tool_name, SHA-256(tool_args))` within 5 minutes. If found: execute immediately. Prevents infinite confirmation loops.

---

## 3. Vectorize + Migration

All code exists (embeddings, hybrid search, memory API, 80+ tests). Infrastructure only:

```bash
npx wrangler vectorize create moltworker-embeddings --dimensions=384 --metric=cosine
npx wrangler d1 migrations apply moltworker-db   # runs 003_memory.sql
npx wrangler deploy
```

### 3a. Adaptive Thinking / Reasoning Support (All Providers)

See Section 1b for full details. Implementation summary:

**Anthropic** (`src/routing/transformers/anthropic.ts`):
- Map `reasoning.effort` → `thinking: { type: "adaptive" }` + `output_config: { effort }`
- Strip `thinking` content blocks from response normalization (return text only)
- No new beta header needed

**OpenAI** (`src/routing/transformers/openai.ts`):
- Pass through `reasoning: { effort }` field (verify unknown-field passthrough with test)

**Google** (`src/routing/transformers/google.ts`):
- Map `reasoning.effort` → `generationConfig.thinkingConfig: { thinkingLevel }`
- Strip thinking content from response normalization

---

## 4. Secrets

**Already set:** OPENAI_API_KEY, ADMIN_API_KEY, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, SANDBOX_AUTH_TOKEN, TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET, Google OAuth tokens, BRAVE_SEARCH_KEY, GRANOLA_API_KEY, Atlassian tokens

**Still missing (set manually):**
```bash
wrangler secret put ANTHROPIC_API_KEY   # Multi-provider fallback (Claude)
wrangler secret put GOOGLE_AI_KEY       # Multi-provider fallback (Gemini)
```

---

## 5. User Guide

Update `docs/QUICKSTART.md` with v.2 operator section:
1. Prerequisites
2. Persona customization (edit `persona/`, upload via `scripts/setup-cloudflare.sh`)
3. OpenClaw config (key settings: model routing, heartbeat, thinking level)
4. Telegram setup (bot creation, webhook, send `/start`)
5. HITL confirmation flow (buttons, 25s fast path, slow path)
6. Heartbeat / briefings (`HEARTBEAT.md` customization)
7. Troubleshooting (container not starting, MCP timeout, confirmation expired)

---

## 6. Deployment Ordering

Deploy code FIRST, then onboard OC. The Worker is already live; we're updating it.

| Step | Action | Depends On |
|------|--------|-----------|
| 1 | Write code changes (HITL poll loop, check_confirmation, transformer updates, ag-ui events) | — |
| 2 | Write openclaw.json, HEARTBEAT.md, update persona/TOOLS.md | — |
| 3 | Run tests, typecheck, lint | Steps 1-2 |
| 4 | `npx wrangler deploy` — deploy updated Worker code | Step 3 |
| 5 | `wrangler secret put ANTHROPIC_API_KEY` + `GOOGLE_AI_KEY` | Step 4 |
| 6 | `npx wrangler vectorize create moltworker-embeddings --dimensions=384 --metric=cosine` | Step 4 |
| 7 | `npx wrangler d1 migrations apply moltworker-db` (migration 003) | Step 4 |
| 8 | `scripts/setup-cloudflare.sh` — upload persona files + openclaw.json to R2 | Step 4 |
| 9 | Verify: health endpoint, memory API, Telegram HITL smoke test | Steps 5-8 |

Rationale: Deploy code first so the Worker has the HITL poll loop and check_confirmation tool ready. Then set secrets (so multi-provider routing works). Then initialize Vectorize + D1 migration. Finally upload persona files to R2. Last step is the smoke test.

---

## Security Layering

```
OpenClaw → MCP Call → Worker Security Pipeline → Tool Execution
  │                      │
  ├─ OC tool policy      ├─ Tool policy (deny/ask/allow)
  │  (minimal, deny      ├─ Credential filter (Invariant #1)
  │   groups)             ├─ PII scrubber (Invariant #10)
  │                       ├─ Rate limiter (Invariant #9)
  ├─ OC loop detection    ├─ Loop guard (Invariant #11)
  │  (warn@3, block@5)    ├─ SSRF check (Invariant #8)
  │                       ├─ Path whitelist (Invariant #12)
  └─ OC exec: deny        ├─ Confirmation gate (HITL)
                           ├─ Prompt injection scanner
                           └─ Audit logger (Invariant #2)
```

---

## Files to Create/Modify

### New Files
- `openclaw.json` — OpenClaw gateway config (root or persona/)
- `persona/HEARTBEAT.md` — Briefing checklist
- `src/tools/check-confirmation.ts` — Confirmation polling tool

### Modified Files
- `src/handlers/mcp-server.ts` — 25s poll loop, ag-ui event emission, re-call bypass
- `src/security/tool-policy.ts` — Register check_confirmation (auto-approved)
- `src/agui/event-types.ts` — Add STATE_DELTA, STEP_STARTED, STEP_FINISHED
- `src/routing/transformers/anthropic.ts` — Adaptive thinking: map reasoning.effort → thinking + output_config, strip thinking blocks from response
- `src/routing/transformers/openai.ts` — Verify reasoning.effort passthrough (may already work)
- `src/routing/transformers/google.ts` — Map reasoning.effort → thinkingConfig.thinkingLevel, strip thinking from response
- `persona/TOOLS.md` — Add check_confirmation tool + HITL docs
- `scripts/setup-cloudflare.sh` — Upload openclaw.json + HEARTBEAT.md to R2
- `docs/QUICKSTART.md` — v.2 operator guide section

### Existing Files (Reference/Reuse)
- `src/security/confirmation-gate.ts` — requestConfirmation(), pollConfirmation() (reuse as-is)
- `src/handlers/telegram-webhook.ts` — Callback handler (reuse as-is)
- `src/routing/provider-config.ts` — MODEL_PREFIX_MAP, resolveProvider() (reuse as-is)
- `src/routing/transformers/openai.ts`, `google.ts` — (reuse as-is)
- `src/routing/prompt-cache.ts` — detectCacheUsage() (reuse as-is)
- `src/handlers/agui-events.ts` — SSE stream handler (reuse as-is)

---

## Verification

1. **Unit tests**: `pnpm test` — all 990+ existing tests pass + ~40-60 new tests
2. **Type check**: `pnpm typecheck` — no errors
3. **Lint**: `pnpm lint` — clean
4. **openclaw.json validation**: `openclaw doctor` in container (or JSON5 parse test)
5. **Vectorize**: After `wrangler vectorize create`, POST to `/api/admin/memory/observe` and GET `/api/admin/memory/search` to verify hybrid search works
6. **HITL flow**:
   - Call an "ask" tier tool via MCP → verify Telegram button appears
   - Tap Approve within 25s → verify tool executes (fast path)
   - Let 25s expire → verify pending_confirmation returned → call check_confirmation
7. **Multi-provider routing + reasoning**:
   - Send request with `model: "gpt-5.4"` + `reasoning: { effort: "high" }` → verify OpenAI route + reasoning passthrough
   - Send request with `model: "claude-opus-4-6"` + `reasoning: { effort: "medium" }` → verify Anthropic route + adaptive thinking
   - Send request with `model: "gemini-3.1-flash-lite"` + `reasoning: { effort: "medium" }` → verify Google route + thinkingLevel mapping
8. **Deploy**: `npx wrangler deploy` → verify health endpoint
