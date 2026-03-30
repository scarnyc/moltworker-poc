# Moltworker State Machine — v1 (Wave 15)

**Date:** 2026-03-30
**Version:** 1.0 (post-Wave 15)
**Tools:** 35 | **Tests:** 1729 | **Security Invariants:** 13

---

## Overview

Moltworker is a security-hardened OpenClaw agent runtime on Cloudflare. The Worker acts as the trust boundary — all credentials, policy enforcement, and audit logging live here. The container (OpenClaw) drives the agent loop but reaches the Worker for every external action.

Cloudflare platform services provide the outer security perimeter — Zero Trust Access, AI Gateway with Guardrails, and the container sandbox. The Worker's 16-phase pipeline is the inner perimeter.

Three entry points feed into a unified MCP tool execution pipeline:

```
Telegram Message ─┐
                  ├──> Container (OpenClaw) ──> Worker MCP Pipeline ──> External APIs
Cron Trigger ─────┘                                    │
                                                       ├── Jira (8 tools)
Admin API ────────────> Worker directly                ├── Google (6 tools)
                                                       ├── Browser (8 tools)
                                                       ├── Memory (3 tools)
                                                       ├── Telegram (1 tool)
                                                       ├── Code (2 tools)
                                                       ├── Brave Search (1 tool)
                                                       ├── Granola (3 tools)
                                                       ├── Runtime (1 tool)
                                                       ├── Planning (1 tool)
                                                       └── Confirmation (1 tool)
```

---

## 0. Full Platform Architecture (Cloudflare + Worker + Container)

```
┌─────────────────────────────────────────────────────────────────────────────────┐
│                         CLOUDFLARE EDGE NETWORK                                │
│                                                                                 │
│  ┌──────────────────────────────────────────────────────────────────────────┐   │
│  │                    ZERO TRUST ACCESS (Outer Perimeter)                   │   │
│  │                                                                          │   │
│  │  • JWT validation on admin routes (CF-Access-Jwt-Assertion header)      │   │
│  │  • JWKS fetched from {team}.cloudflareaccess.com/cdn-cgi/access/certs   │   │
│  │  • RS256 signature verification + audience + expiry checks              │   │
│  │  • Protects: /api/admin/* (audit export, memory observe/search)         │   │
│  │  • NOT on: /api/health (public), /api/telegram/webhook (secret-based),  │   │
│  │    /api/mcp, /api/sandbox/* (sandbox-auth token-based)                  │   │
│  │                                                                          │   │
│  │  Status: Middleware implemented (jwt-validation.ts), CF Access app       │   │
│  │  pending configuration for human-facing dashboard routes                 │   │
│  └──────────────────────────────────────────────────────────────────────────┘   │
│                                                                                 │
│  ┌──────────────────────────────────────────────────────────────────────────┐   │
│  │                    AI GATEWAY (LLM Traffic Control)                      │   │
│  │                                                                          │   │
│  │  Gateway: moltworker (account a75a8f26...)                              │   │
│  │  Base URL: gateway.ai.cloudflare.com/v1/{account}/moltworker            │   │
│  │                                                                          │   │
│  │  ┌─────────────────────────────────────────────────────────────────┐    │   │
│  │  │  GUARDRAILS (Firewall section of AI Gateway dashboard)         │    │   │
│  │  │                                                                 │    │   │
│  │  │  • Prompt blocking (error code 2016) — blocks harmful prompts  │    │   │
│  │  │  • Response blocking (error code 2017) — blocks harmful output │    │   │
│  │  │  • Worker handles both: llm-proxy.ts returns 403 with          │    │   │
│  │  │    guardrails_prompt_blocked / guardrails_response_blocked      │    │   │
│  │  │  • All blocks audit-logged in D1 (Invariant #2)                │    │   │
│  │  └─────────────────────────────────────────────────────────────────┘    │   │
│  │                                                                          │   │
│  │  Features:                                                              │   │
│  │  • Rate limiting (primary Invariant #9 enforcement)                     │   │
│  │  • Request/response logging                                             │   │
│  │  • Caching (semantic deduplication)                                     │   │
│  │  • Multi-provider routing (OpenAI, Anthropic, Google via gateway)       │   │
│  │  • DLP (Data Loss Prevention) — available under Firewall, no policies   │   │
│  │    configured yet                                                        │   │
│  └──────────────────────────────────────────────────────────────────────────┘   │
│                                                                                 │
│  ┌──────────────────────────────────────────────────────────────────────────┐   │
│  │                    WORKER (Inner Trust Boundary)                         │   │
│  │                                                                          │   │
│  │  Auth layers:                                                           │   │
│  │  • Telegram webhook → webhook secret (timing-safe) + user allowlist     │   │
│  │  • Container routes → SANDBOX_AUTH_TOKEN Bearer token (timing-safe)     │   │
│  │  • Admin routes → CF Access JWT + ADMIN_API_KEY (double auth)           │   │
│  │                                                                          │   │
│  │  16-phase MCP pipeline (see Section 6)                                  │   │
│  │  LLM proxy → AI Gateway → OpenAI / Anthropic / Google                  │   │
│  │  14 Workers Secrets (credentials never in container env)                │   │
│  │                                                                          │   │
│  │  Storage:                                                               │   │
│  │  • D1 — audit log (SHA-256 chain), memory (FTS5), confirmations        │   │
│  │  • R2 — sessions, workspace, skills, audit-logs                        │   │
│  │  • KV — skill metadata, config                                         │   │
│  │  • Durable Objects — SessionDO (turns, budgets, alarms)                │   │
│  │  • Vectorize — memory embeddings (384-dim, cosine similarity)          │   │
│  └──────────────────────────────────────────────────────────────────────────┘   │
│                                                                                 │
│  ┌──────────────────────────────────────────────────────────────────────────┐   │
│  │                    CONTAINER SANDBOX (Firecracker VM)                    │   │
│  │                                                                          │   │
│  │  OpenClaw agent runtime:                                                │   │
│  │  • enableInternet: true (can reach internet)                            │   │
│  │  • BUT: no real API keys (OPENAI_API_KEY = "placeholder")              │   │
│  │  • All external actions go through Worker MCP server                    │   │
│  │  • R2 FUSE mounts: skills (ro), sessions (rw), workspace (rw)          │   │
│  │  • sleepAfter: 10m (auto-destroy after inactivity)                     │   │
│  │  • Local MCP: container_shell (stripped env), container_git (tiered)    │   │
│  │                                                                          │   │
│  │  Security:                                                              │   │
│  │  • fs.workspaceOnly: true — file ops confined to /root/.openclaw/       │   │
│  │  • exec.security: "deny" — no shell commands                           │   │
│  │  • browser.enabled: false — browser via Worker MCP only (audited)       │   │
│  │  • Skill tools array = runtime permission boundary                      │   │
│  └──────────────────────────────────────────────────────────────────────────┘   │
│                                                                                 │
└─────────────────────────────────────────────────────────────────────────────────┘
```

### Request Flow Through All Layers

```
Human (Telegram)
    │
    ▼
┌─ Telegram Bot API ─────────────────────────────────────────────────────────────┐
│  Delivers update to webhook URL                                                │
└────────────────────────────────────────────────────────────────────────────────┘
    │
    ▼
┌─ Cloudflare Edge ──────────────────────────────────────────────────────────────┐
│  DDoS protection, TLS termination, geographic routing                          │
│  (No Zero Trust here — webhook uses secret-based auth, not JWT)                │
└────────────────────────────────────────────────────────────────────────────────┘
    │
    ▼
┌─ Worker: Telegram Webhook Handler ─────────────────────────────────────────────┐
│  1. Webhook secret validation (timing-safe compare)                            │
│  2. Multi-user allowlist check (TELEGRAM_ALLOWED_USER_IDS)                     │
│  3. Per-user rate limiting (in-memory sliding window)                          │
│  4. Optional passphrase gate (KV-backed)                                       │
│  5. Route: callback_query → HITL resolution, message → delegation              │
└────────────────────────────────────────────────────────────────────────────────┘
    │
    ▼
┌─ Worker: Delegation ───────────────────────────────────────────────────────────┐
│  1. Audit log delegation request                                               │
│  2. Refresh MEMORY.md hot cache (Gemini Flash via AI Gateway)                  │
│  3. Inject conversation context from SessionDO                                 │
│  4. Write prompt + metadata to R2                                              │
│  5. Spawn container (Durable Object → Firecracker VM)                          │
└────────────────────────────────────────────────────────────────────────────────┘
    │
    ▼
┌─ Container: OpenClaw Agent Loop ───────────────────────────────────────────────┐
│  Reads prompt.md from R2 FUSE → enters reasoning loop:                         │
│                                                                                │
│  ┌─ LLM Call ──────────────────────────────────────────────────────────────┐   │
│  │  Container → Worker LLM Proxy → AI Gateway → Provider (OpenAI/Claude)   │   │
│  │                                                                          │   │
│  │  AI Gateway Guardrails check:                                           │   │
│  │  • Prompt scan → 2016 block if harmful                                  │   │
│  │  • Response scan → 2017 block if harmful                                │   │
│  │  • Rate limiting enforced at gateway level                              │   │
│  │  • Request/response logged for observability                            │   │
│  │                                                                          │   │
│  │  Worker LLM Proxy:                                                      │   │
│  │  • Injects real API key (container has "placeholder")                   │   │
│  │  • Transforms request format (OpenAI ↔ Anthropic ↔ Google)             │   │
│  │  • Handles guardrails blocks (403 + audit log)                          │   │
│  │  • Tracks token usage for context pressure signaling                    │   │
│  └──────────────────────────────────────────────────────────────────────────┘   │
│                                                                                │
│  ┌─ Tool Call ─────────────────────────────────────────────────────────────┐   │
│  │  Container → Worker MCP Server → 16-phase security pipeline             │   │
│  │                                                                          │   │
│  │  [See Section 6 for full 16-phase breakdown]                            │   │
│  │                                                                          │   │
│  │  Key phases:                                                            │   │
│  │  • Injection scan (args) → audit → rate limit → loop guard             │   │
│  │  • Policy gate (deny/ask/allow) → HITL if ask                          │   │
│  │  • Budget check → credential scope → EXECUTE                           │   │
│  │  • Injection scan (result) → credential filter → PII scrub             │   │
│  │  • Size cap → trust-level delimiters → MCP response                    │   │
│  └──────────────────────────────────────────────────────────────────────────┘   │
│                                                                                │
│  Agent writes response.md to R2 FUSE mount                                     │
│  Container POSTs /api/sandbox/delegation-callback                              │
└────────────────────────────────────────────────────────────────────────────────┘
    │
    ▼
┌─ Worker: Delegation Callback ──────────────────────────────────────────────────┐
│  1. Read response from R2                                                      │
│  2. Filter credentials (Invariant #1) + scrub PII (Invariant #10)              │
│  3. Pre-filter full response before chunking                                   │
│  4. splitAndSend (max 5 × 4096 chars, per-chunk re-filter)                     │
│  5. Store turn in SessionDO, persist context to R2                             │
│  6. Generate fallback diary entry if OC didn't mem_observe                     │
│  7. Audit completion                                                           │
└────────────────────────────────────────────────────────────────────────────────┘
    │
    ▼
Human receives 1-5 Telegram messages
```

### Auth Matrix

| Route | Layer 1 (CF Platform) | Layer 2 (Worker Auth) | Layer 3 (Worker Logic) |
|-------|----------------------|----------------------|------------------------|
| `GET /api/health` | Edge (DDoS only) | None (public) | — |
| `POST /api/telegram/webhook` | Edge | Webhook secret (timing-safe) | Allowlist + rate limit + passphrase |
| `POST /api/mcp` | Edge | SANDBOX_AUTH_TOKEN Bearer | 16-phase pipeline |
| `POST /api/sandbox/llm` | Edge + **AI Gateway** | SANDBOX_AUTH_TOKEN Bearer | Guardrails (2016/2017) |
| `POST /api/sandbox/*` | Edge | SANDBOX_AUTH_TOKEN Bearer | Per-route handler |
| `GET/POST /api/admin/*` | Edge + **Zero Trust JWT** | CF-Access-Jwt-Assertion | ADMIN_API_KEY |
| `Cron triggers` | Internal (CF scheduler) | N/A | Audit + pipeline |

### Cloudflare Services Used

| Service | Purpose | Config Location |
|---------|---------|-----------------|
| **Workers** | Application runtime | `wrangler.toml` |
| **Containers** (Firecracker) | OpenClaw sandbox | `wrangler.toml [[containers]]` |
| **AI Gateway** | LLM rate limiting, logging, guardrails, caching | Dashboard: AI > AI Gateway > moltworker |
| **AI Gateway Guardrails** | Prompt/response content filtering | Dashboard: AI Gateway > Firewall > Guardrails |
| **AI Gateway DLP** | Data loss prevention (not yet configured) | Dashboard: AI Gateway > Firewall > DLP |
| **Zero Trust Access** | JWT-based admin route protection | Dashboard: Zero Trust > Access > Applications |
| **D1** | Structured data (audit, memory, confirmations) | `wrangler.toml [[d1_databases]]` |
| **R2** | Object storage (sessions, workspace, skills, audit) | `wrangler.toml [[r2_buckets]]` |
| **KV** | Key-value config (skill metadata) | `wrangler.toml [[kv_namespaces]]` |
| **Durable Objects** | Stateful session management + container lifecycle | `wrangler.toml [[durable_objects]]` |
| **Vectorize** | Memory embeddings (384-dim cosine) | `wrangler.toml [[vectorize]]` |
| **Workers Secrets** | Credential storage (14 secrets) | `wrangler secret put` |
| **Cron Triggers** | Scheduled briefing + consolidation | `wrangler.toml [triggers]` |

---

## 1. Entry Points

```mermaid
graph LR
    TG[Telegram Bot] -->|POST /api/telegram/webhook| WH[Webhook Handler]
    CR[Cloudflare Cron] -->|scheduled event| SC[Scheduled Handler]
    CT[Container] -->|POST /api/mcp| MCP[MCP Server]
    CT -->|POST /api/sandbox/llm| LLM[LLM Proxy]
    CT -->|POST /api/sandbox/delegation-callback| CB[Delegation Callback]
    AD[Admin] -->|POST /api/admin/memory/*| MEM[Memory Admin]
    PB[Public] -->|GET /api/health| HE[Health Check]
```

| Route | Handler | Auth | Purpose |
|-------|---------|------|---------|
| `GET /api/health` | Health check | Public | Deployment verification |
| `POST /api/telegram/webhook` | `telegram-webhook.ts` | Webhook secret + allowlist | User messages + HITL button callbacks |
| `POST /api/mcp` | `mcp-server.ts` | Sandbox auth token | Tool execution (35 tools) |
| `POST /api/sandbox/llm` | `llm-proxy.ts` | Sandbox auth token | LLM calls via AI Gateway |
| `POST /api/sandbox/delegation-callback` | `delegation-callback.ts` | Sandbox auth token | Container completion notification |
| `Cron 30 11 * * *` | `scheduled.ts` | N/A (internal) | Daily briefing pipeline |
| `Cron 0 4 * * *` | `memory-consolidation.ts` | N/A (internal) | Midnight memory consolidation + TTL cleanup |

---

## 2. Telegram Flow (Ad-Hoc Requests)

```mermaid
stateDiagram-v2
    [*] --> WebhookReceived: POST /api/telegram/webhook

    WebhookReceived --> SecretValidation: Validate webhook secret
    SecretValidation --> AllowlistCheck: Timing-safe compare
    AllowlistCheck --> RateLimit: Multi-user allowlist
    RateLimit --> PassphraseGate: Per-user rate limit
    PassphraseGate --> RouteUpdate: Optional KV passphrase

    RouteUpdate --> CallbackQuery: callback_query (button click)
    RouteUpdate --> TextMessage: message.text (user message)

    CallbackQuery --> ResolveConfirmation: Parse approve/deny:confId
    ResolveConfirmation --> UpdateD1: UPDATE pending_confirmations
    UpdateD1 --> AnswerCallback: Telegram answerCallbackQuery
    AnswerCallback --> [*]

    TextMessage --> DelegateToContainer: Fire-and-forget via waitUntil
    DelegateToContainer --> UpdateMemoryHotCache: Refresh MEMORY.md (best-effort)
    UpdateMemoryHotCache --> InjectContext: Load prior turns from SessionDO
    InjectContext --> StoreTurn: addTurn(user) to SessionDO
    StoreTurn --> WritePromptR2: Write prompt.md to R2
    WritePromptR2 --> WriteMetadataR2: Write metadata.json to R2
    WriteMetadataR2 --> RefreshGoogleToken: Short-lived read-only token
    RefreshGoogleToken --> SpawnContainer: createOpenClawContainer()
    SpawnContainer --> [*]: Container runs autonomously
```

**Container runs OpenClaw agent loop:**
1. Reads `prompt.md` from R2 FUSE mount
2. Calls Worker MCP server for tool execution
3. Calls Worker LLM proxy for model inference
4. Writes `response.md` to R2 FUSE mount
5. POSTs `/api/sandbox/delegation-callback` when done

---

## 3. Delegation Callback (Response Delivery)

```mermaid
stateDiagram-v2
    [*] --> CallbackReceived: POST /api/sandbox/delegation-callback

    CallbackReceived --> ValidateBody: Parse {sessionId, exitCode}
    ValidateBody --> ReadMetadata: R2 sessions/{id}/current/metadata.json
    ReadMetadata --> ReadResponse: R2 sessions/{id}/current/response.md

    ReadResponse --> EmptyCheck: Response present?
    EmptyCheck --> TimeoutFallback: No → send fallback message
    EmptyCheck --> TimeoutMarkerCheck: Yes → check for OC markers

    TimeoutMarkerCheck --> BuildTimeoutSummary: "No reply from agent"
    TimeoutMarkerCheck --> SecurityFilter: Real response

    SecurityFilter --> FilterCredentials: Invariant #1
    FilterCredentials --> ScrubPII: Invariant #10
    ScrubPII --> StripDebugJSON: Remove container stderr leaks
    StripDebugJSON --> PreFilterFull: Full-response credential filter
    PreFilterFull --> SplitAndSend: splitAndSend (max 5 x 4096 chars)

    SplitAndSend --> StoreSessionDO: addTurn(assistant) — full response
    StoreSessionDO --> PersistContextR2: Append to context.json
    PersistContextR2 --> FallbackDiary: Generate mem_observe if OC didn't
    FallbackDiary --> AuditCompletion: telegram_delegation_complete
    AuditCompletion --> [*]

    TimeoutFallback --> AuditTimeout: telegram_delegation_timeout
    AuditTimeout --> [*]
    BuildTimeoutSummary --> AuditTimeout
```

---

## 4. Cron Briefing Pipeline

```mermaid
stateDiagram-v2
    [*] --> CronTrigger: Cloudflare Cron 30 11 * * * UTC

    CronTrigger --> AuditStart: Log cron_dispatch
    AuditStart --> IndexMemory: Index R2 markdown → D1
    IndexMemory --> UpdateHotCache: Refresh MEMORY.md
    UpdateHotCache --> LoadSkill: loadSkillContext("comprehensive-update")
    LoadSkill --> RefreshToken: Google read-only token
    RefreshToken --> WritePrompt: Skill prompt → R2
    WritePrompt --> SpawnContainer: createOpenClawContainer()
    SpawnContainer --> PollR2: Poll response.md (5 min, 1s interval)

    PollR2 --> Timeout: No response after 5 min
    PollR2 --> GotResponse: response.md found

    GotResponse --> PreFilter: filterCredentials + scrubPii (full)
    PreFilter --> SplitSend: splitAndSend to Telegram
    SplitSend --> AuditComplete: briefing_complete
    AuditComplete --> Cleanup: container.destroy()
    Cleanup --> [*]

    Timeout --> SendError: "Briefing timed out"
    SendError --> AuditComplete
```

---

## 5. Midnight Memory Consolidation

```mermaid
stateDiagram-v2
    [*] --> CronMidnight: Cloudflare Cron 0 4 * * * UTC

    CronMidnight --> PruneOldTurns: DELETE session_turns > 7 days
    PruneOldTurns --> TTLCleanup: DELETE memory_entries WHERE expires_at < now
    TTLCleanup --> Query24h: Last 24h diary entries
    Query24h --> Query7d: Last 7d diary entries
    Query7d --> ReadMemory: Current MEMORY.md from R2
    ReadMemory --> LLMCompose: Gemini Flash Lite consolidation

    LLMCompose --> PatternDetect: 3+ occurrences spanning 7+ days → Principles
    PatternDetect --> UpdateRecent: Replace Recent Sessions (last 2-3 days)
    UpdateRecent --> UpdateActive: Active Context (demote stale items)
    UpdateActive --> CapLines: Max 500 lines
    CapLines --> FilterOutput: filterCredentials (defense-in-depth)
    FilterOutput --> WriteR2: workspace/MEMORY.md
    WriteR2 --> Housekeeping: Noise cleanup + stale archival
    Housekeeping --> AuditComplete: consolidation_complete
    AuditComplete --> [*]
```

**Memory TTL Defaults:**

| Category | TTL | Rationale |
|----------|-----|-----------|
| `briefing` | 30 days | Daily briefings expire after 1 month |
| `chat` | 14 days | Conversation memories expire after 2 weeks |
| `project` | 90 days | Project context lasts a quarter |
| `principle` | Never | Promoted patterns are permanent |

---

## 6. MCP Tool Execution Pipeline (16 Phases)

This is the core of the system — every tool call from the container flows through these 16 phases.

```mermaid
stateDiagram-v2
    [*] --> Parse: 1. Parse JSON-RPC 2.0

    Parse --> Lookup: 2. Tool registry lookup
    Lookup --> InjScanArgs: 3. Injection scan (args)

    InjScanArgs --> InjBlock: HIGH → 403 block
    InjScanArgs --> InjFlag: MEDIUM → flag + continue
    InjScanArgs --> Audit: LOW → continue
    InjFlag --> Audit

    Audit --> AuditFail: D1 unavailable → 503
    Audit --> RateLimit: 4. Audit logged → proceed

    RateLimit --> RateDeny: Exceeded → 429
    RateLimit --> LoopGuard: 5. Within limit → proceed

    LoopGuard --> LoopBlock: 5+ identical → block
    LoopGuard --> LoopWarn: 3+ identical → warn + continue
    LoopGuard --> PolicyGate: < 3 → proceed
    LoopWarn --> PolicyGate

    PolicyGate --> PolicyDeny: DENY tier → 403
    PolicyGate --> PolicyHITL: ASK tier → HITL flow
    PolicyGate --> CredScope: ALLOW tier → proceed

    PolicyHITL --> CheckRecent: Recent approval?
    CheckRecent --> CredScope: Yes → bypass
    CheckRecent --> SendTelegram: No → request confirmation
    SendTelegram --> PollD1: Poll 60s (2s intervals)
    PollD1 --> Approved: User approves → proceed
    PollD1 --> Denied: User denies → 403
    PollD1 --> PollTimeout: 60s elapsed → pending_confirmation
    Approved --> CredScope

    CredScope --> ScopeViolation: Domain mismatch → 403
    CredScope --> BudgetCheck: 9. Valid scope → proceed

    BudgetCheck --> BudgetExhausted: Limit reached → 429
    BudgetCheck --> BudgetDOFail: DO error → 503 (fail-closed)
    BudgetCheck --> Execute: 10. Budget OK → execute

    Execute --> Timeout: Per-tool timeout → 504
    Execute --> ToolError: Handler throws → 500
    Execute --> ToolSuccess: Result returned

    ToolSuccess --> AuditReceipt: 12. Log receipt metadata
    AuditReceipt --> InjScanResult: 13. Injection scan (result)

    InjScanResult --> Quarantine: HIGH → replace content + alert
    InjScanResult --> FlagResult: MEDIUM → flag + continue
    InjScanResult --> CredFilter: LOW → continue
    FlagResult --> CredFilter
    Quarantine --> CredFilter

    CredFilter --> PIIScrub: 14. filterCredentials
    PIIScrub --> BudgetConsume: scrubPii
    BudgetConsume --> Summarize: Consume budget (success only)
    Summarize --> SizeCap: 15. Optional result compression
    SizeCap --> Delimiters: 16. 512KB output cap
    Delimiters --> Response: Trust-level delimiters
    Response --> [*]: MCP JSON-RPC 2.0 response

    InjBlock --> [*]
    AuditFail --> [*]
    RateDeny --> [*]
    LoopBlock --> [*]
    PolicyDeny --> [*]
    Denied --> [*]
    PollTimeout --> [*]
    ScopeViolation --> [*]
    BudgetExhausted --> [*]
    BudgetDOFail --> [*]
    Timeout --> [*]
    ToolError --> [*]
```

### Phase Details

| # | Phase | Invariant | Fail Mode | Handler Location |
|---|-------|-----------|-----------|------------------|
| 1 | Parse & validate | — | 400 Bad Request | mcp-server.ts:149 |
| 2 | Tool registry lookup | #3 | 404 Not Found | mcp-server.ts:226 |
| 3 | Injection scan (args) | #13 | 403 (HIGH), flag (MED) | prompt-injection.ts |
| 4 | Audit logging | #2 | **503 fail-closed** | audit-logger.ts |
| 5 | Rate limiting | #9 | 429 Too Many Requests | rate-limiter.ts |
| 6 | Loop guard | #11 | Block (5+), warn (3+) | loop-guard.ts |
| 7 | Tool policy gate | #3 | 403 (deny), HITL (ask) | tool-policy.ts |
| 8 | HITL confirmation | #3 | Telegram buttons, 60s poll | confirmation-gate.ts |
| 9 | Credential scope | #1 | 403 Domain Mismatch | credential-scope.ts |
| 10 | Budget check | #9 | 429 (exhausted), **503 fail-closed** | session-do.ts |
| 11 | Tool execution | #11 | 504 Timeout, 500 Error | Per-tool handler |
| 12 | Receipt audit | #2 | Best-effort (non-blocking) | mcp-server.ts:794 |
| 13 | Result injection scan | #13 | Quarantine (HIGH), flag (MED) | prompt-injection.ts |
| 14 | Credential + PII filter | #1, #10 | Content stripped | credential-filter.ts, pii-filter.ts |
| 15 | Result summarization | — | Fallback to full result | tool-summarizer.ts |
| 16 | Output cap + delimiters | #4, #13 | Truncate at 512KB | mcp-server.ts:993 |

---

## 7. HITL Confirmation Flow

```mermaid
stateDiagram-v2
    [*] --> ToolCallAsk: Tool has policy "ask"

    ToolCallAsk --> CheckRecent: Check D1 for recent approval (5 min)
    CheckRecent --> Bypass: Found → skip confirmation
    CheckRecent --> CreateConf: Not found → new confirmation

    CreateConf --> InsertD1: INSERT pending_confirmations
    InsertD1 --> SendTelegram: Send message + inline keyboard
    SendTelegram --> TelegramFail: API error → rollback D1, throw
    SendTelegram --> PollLoop: Start polling (60s max, 2s interval)

    PollLoop --> StillPending: Status = pending → wait 2s
    StillPending --> PollLoop: Loop
    PollLoop --> UserApproved: Status = approved
    PollLoop --> UserDenied: Status = denied
    PollLoop --> PollTimeout: 60s elapsed

    UserApproved --> ExecuteTool: Proceed to tool execution
    UserDenied --> Return403: Return denied error
    PollTimeout --> ReturnPending: Return pending_confirmation JSON

    ReturnPending --> AgentCallsCheck: Agent calls check_confirmation later
    AgentCallsCheck --> DeferredExec: Approved after timeout → execute now
    AgentCallsCheck --> StillPendingResult: Still pending → tell agent to wait
    AgentCallsCheck --> ExpiredResult: TTL expired (5 min) → tell agent

    DeferredExec --> ApplySecurity: Full security pipeline per-step
    ApplySecurity --> CacheResult: Cache sanitized result in D1
    CacheResult --> ReturnResult: Return to agent

    Bypass --> ExecuteTool
    ExecuteTool --> [*]
    Return403 --> [*]
    ReturnResult --> [*]
    StillPendingResult --> [*]
    ExpiredResult --> [*]
```

---

## 8. Approval Bundles (Action Plans)

```mermaid
stateDiagram-v2
    [*] --> Propose: Agent calls propose_action_plan

    Propose --> ValidateSteps: Validate all steps (tools exist, args valid, no deny-tier)
    ValidateSteps --> ValidationFail: Errors → return validation_failed
    ValidateSteps --> CreateBundle: All valid

    CreateBundle --> InsertD1: INSERT pending_confirmations + plan_steps JSON
    InsertD1 --> SendPlanTelegram: Formatted plan + Approve All / Deny
    SendPlanTelegram --> ReturnPending: { status: pending_confirmation, confirmationId }

    ReturnPending --> AgentPolls: Agent calls check_confirmation
    AgentPolls --> PlanApproved: User approved
    AgentPolls --> PlanDenied: User denied
    AgentPolls --> PlanExpired: TTL expired

    PlanApproved --> ExecutePlan: Sequential step execution

    state ExecutePlan {
        [*] --> RateLimitCheck: Per-step rate limiter
        RateLimitCheck --> LoopGuardCheck: Per-step loop guard
        LoopGuardCheck --> BudgetCheck: Per-step budget check (write tools)
        BudgetCheck --> AuditStep: Log plan_step_execute
        AuditStep --> RunTool: tool.handler() with timeout
        RunTool --> InjectionScan: Scan result for injection
        InjectionScan --> CredPIIFilter: filterCredentials + scrubPii per-step
        CredPIIFilter --> CollectReceipt: Store receipt
        CollectReceipt --> NextStep: Success → next step
        CollectReceipt --> StopExecution: Failure → skip remaining
    }

    ExecutePlan --> VerifyPhase: verifyAfter? Re-check unverified Jira receipts
    VerifyPhase --> ReportPhase: reportTo? Send Telegram summary
    ReportPhase --> CacheResult: Cache sanitized result in D1
    CacheResult --> ReturnResult: Return PlanExecutionResult
    ReturnResult --> [*]

    ValidationFail --> [*]
    PlanDenied --> [*]
    PlanExpired --> [*]
```

**Plan Execution Constraints:**

| Constraint | Value | Rationale |
|------------|-------|-----------|
| Max steps per plan | 5 | Bound execution time + blast radius |
| Step timeout | 30s | Same as individual tool timeout |
| Failure behavior | Stop + skip remaining | Prevent partial inconsistency |
| Budget enforcement | Per-step (fail-closed) | Same as MCP pipeline |
| Injection scan | Per-step | Quarantine halts plan |
| Credential/PII filter | Per-step | CLAUDE.md: "same security pipeline" |

---

## 9. Memory System

```mermaid
stateDiagram-v2
    state "Write Path" as WP {
        [*] --> MemObserve: Agent calls mem_observe
        MemObserve --> ScrubContent: filterCredentials + scrubPii
        ScrubContent --> ValidateSize: Per-entry cap (256KB)
        ValidateSize --> ComputeHash: SHA-256 content dedup
        ComputeHash --> InsertD1: memory_entries + FTS5
        InsertD1 --> SetTTL: Category-based expires_at
        SetTTL --> GenerateEmbedding: Vectorize (384-dim)
        GenerateEmbedding --> UpsertVector: Vectorize index
        UpsertVector --> AuditWrite: mem_observe logged
    }

    state "Read Path" as RP {
        [*] --> MemSearch: Agent calls mem_search
        MemSearch --> FTS5: D1 full-text search
        MemSearch --> Vectorize: Semantic embedding search
        FTS5 --> RRF: Reciprocal Rank Fusion (0.4 FTS + 0.6 vector)
        Vectorize --> RRF
        RRF --> TruncateResults: Content capped at 2000 chars/result
        TruncateResults --> ReturnResults: JSON response
    }

    state "Hot Cache" as HC {
        [*] --> StalenessCheck: MEMORY.md modified < 30 min ago?
        StalenessCheck --> SkipUpdate: Fresh → use existing
        StalenessCheck --> QueryDiaries: Stale → query last 48h entries
        QueryDiaries --> LLMCompose: Gemini Flash Lite
        LLMCompose --> WriteR2: workspace/MEMORY.md (500-line cap)
    }

    state "Consolidation" as CON {
        [*] --> PruneTurns: Archive session turns > 7 days
        PruneTurns --> CleanupTTL: DELETE expired entries
        CleanupTTL --> QueryEntries: Last 24h + 7d diaries
        QueryEntries --> PatternDetect: Gemini: 3+ occurrences → Principles
        PatternDetect --> WriteConsolidated: Updated MEMORY.md
    }
```

---

## 10. Session State (Durable Object)

```mermaid
stateDiagram-v2
    [*] --> NewSession: First message from chatId

    NewSession --> ActiveSession: tg-{chatId}-{timestamp}

    state ActiveSession {
        [*] --> AddUserTurn: User message
        AddUserTurn --> AgentProcessing: Container executes
        AgentProcessing --> AddAssistantTurn: Response received
        AddAssistantTurn --> WaitForNext: Idle
        WaitForNext --> AddUserTurn: Next message (< 240 min)
        WaitForNext --> SummaryAlarm: 30 min silence
        SummaryAlarm --> ArchiveTurns: Summarize + archive
        ArchiveTurns --> WaitForNext: Resume waiting
    }

    ActiveSession --> SessionExpired: 240 min idle
    SessionExpired --> NewSession: Next message creates new session
```

**SessionDO SQLite Tables:**

| Table | Purpose | Key Fields |
|-------|---------|------------|
| `turns` | Conversation history | session_id, role, content, token_estimate |
| `sessions` | Session metadata | created_at, last_activity_at, summary_status |
| `tool_budgets` | Per-session write limits | tool_name, used, budget_limit |

---

## 11. Security Invariants Map

| # | Invariant | Where Enforced | Fail Mode |
|---|-----------|----------------|-----------|
| 1 | No credentials in output | MCP Phase 14 + delegation-callback + scheduled | Content stripped |
| 2 | All tool calls audited | MCP Phase 4 + plan per-step | **Fail-closed** (503) |
| 3 | Blocked tools enforced | MCP Phase 7 (deny/ask/allow) | 403 Forbidden |
| 4 | Memory size caps | MCP Phase 16 (512KB) + indexer (256KB/entry) | Truncate / reject |
| 5 | No credentials in memory | indexer.ts scrubContent() | Content scrubbed |
| 6 | Policy frozen at startup | Object.freeze() on policy + budgets | Immutable |
| 7 | Tamper-evident audit | AuditLogger SHA-256 hash chain | Hash chain in D1 |
| 8 | SSRF blocked | validateEgressUrl() on every fetch | Throw on private IPs |
| 9 | Per-session rate limiting | MCP Phase 5 + executePlan per-step | 429 / fail-closed |
| 10 | PII scrubbed | MCP Phase 14 + delegation-callback + scheduled | Content redacted |
| 11 | Loop guard | MCP Phase 6 + executePlan per-step | Block at 5 reps |
| 12 | Path whitelist | Container filesystem policy | Sandbox enforced |
| 13 | Result injection scan | MCP Phase 13 + executePlan per-step | Quarantine (HIGH) |

---

## 12. Tool Inventory (35 Tools)

| Service | Tool | Policy | Budget | HITL |
|---------|------|--------|--------|------|
| **Jira** | search_jira | allow | — | No |
| | get_jira_issue | allow | — | No |
| | create_jira_issue | ask | 5/session | Yes |
| | transition_jira_issue | ask | 10/session | Yes |
| | update_jira_issue | ask | 10/session | Yes |
| | add_jira_comment | allow | 15/session | No |
| | rank_jira_issue | allow | 15/session | No |
| | get_jira_board | allow | — | No |
| **Google** | google_gmail_list | allow | — | No |
| | google_calendar_events | allow | — | No |
| | google_calendar_list | allow | — | No |
| | google_drive_list | allow | — | No |
| | send_email | ask | 3/session | Yes |
| | create_calendar_event | ask | 3/session | Yes |
| **Granola** | list_granola_meetings | allow | — | No |
| | get_granola_meeting | allow | — | No |
| | query_granola_meetings | allow | — | No |
| **Brave** | brave_search | allow | — | No |
| **Telegram** | send_telegram_message | allow | 10/session | No |
| **Code** | delegate_code_task | ask | 3/session | Yes |
| | git_push | ask | 2/session | Yes |
| **Browser** | browser_navigate | allow | — | No |
| | browser_snapshot | allow | — | No |
| | browser_click | allow | — | No |
| | browser_fill | allow | — | No |
| | browser_select | allow | — | No |
| | browser_screenshot | allow | — | No |
| | browser_evaluate | allow | — | No |
| | batch_web_action | ask | 3/session | Yes |
| **Memory** | mem_search | allow | — | No |
| | mem_observe | allow | — | No |
| | workspace_ls | allow | — | No |
| **Runtime** | get_runtime_info | allow | — | No |
| **Planning** | propose_action_plan | allow | 5/session | Internal |
| **Confirmation** | check_confirmation | allow | — | No |

---

## 13. Container ↔ Worker Communication

```
┌─────────────────────────────────────────────────────┐
│                    Container                         │
│                                                     │
│  OpenClaw Agent Loop                                │
│  ├── Reads prompt.md from R2 FUSE mount            │
│  ├── Calls Worker MCP (POST /api/mcp)              │
│  │   └── 35 tools available (filtered by skill)    │
│  ├── Calls Worker LLM Proxy (POST /api/sandbox/llm)│
│  │   └── Routes through AI Gateway                 │
│  ├── Writes response.md to R2 FUSE mount           │
│  └── POSTs /api/sandbox/delegation-callback        │
│                                                     │
│  Local MCP Server (local-tools.js)                  │
│  ├── container_shell (stripped env, allowlist)      │
│  └── container_git (GIT_ACCESS_TIER: read/write)   │
│                                                     │
│  Env: No LLM keys, no SaaS credentials             │
│  Internet: enabled (but no real API keys)           │
│  R2 FUSE: skills (ro), sessions (rw), workspace(rw)│
└─────────────────────────────────────────────────────┘
         │                    ▲
         │ HTTP               │ HTTP
         ▼                    │
┌─────────────────────────────────────────────────────┐
│                    Worker (Trust Boundary)            │
│                                                     │
│  MCP Server ──── 16-phase security pipeline         │
│  LLM Proxy ──── AI Gateway (rate limit, logging)    │
│  Credential Store ──── Workers Secrets (14 secrets) │
│  Audit Log ──── D1 (SHA-256 hash chain)            │
│  Session State ──── Durable Object (SQLite)         │
│  Memory ──── D1 (FTS5 + Vectorize)                 │
│  Storage ──── R2 (sessions, workspace, skills)      │
│  Config ──── KV (skill metadata)                   │
└─────────────────────────────────────────────────────┘
```

**Key Security Principle:** The container has internet access but no real credentials. All external API calls go through the Worker MCP server, which injects credentials at execution time and strips them from results before returning.

---

## 14. Data Flow Summary

```
User → Telegram → Worker → Container (OpenClaw agent loop)
                                ↓
                    Worker MCP ← tool calls
                        ↓
                    [16-phase pipeline]
                        ↓
                    External APIs (Jira, Gmail, Calendar, Brave, etc.)
                        ↓
                    [Result: injection scan → credential filter → PII scrub]
                        ↓
                    Container receives sanitized result
                        ↓
                    Agent reasons, calls more tools or writes response
                        ↓
                    response.md → R2 → Worker callback
                        ↓
                    [Pre-filter full → split → per-chunk filter]
                        ↓
                    Telegram (1-5 messages) → User
```

Every arrow crossing the Worker boundary passes through security invariant enforcement. No shortcut paths exist.
