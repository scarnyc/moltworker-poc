# Moltworker v0 — Request Pipeline State Machine

## Overview

Every agent action flows through a 12-phase pipeline. The Worker is the security boundary — all credentials, validation, and audit live here. The container (OpenClaw) drives the agent loop but has no real API keys.

## State Machine

```mermaid
stateDiagram-v2
    [*] --> TelegramCronInput: Trigger

    TelegramCronInput --> LoadSkill: Route matched
    TelegramCronInput --> [*]: Unknown route

    LoadSkill --> RefreshGoogleToken: Skill loaded (KV + R2)
    LoadSkill --> [*]: Skill not found

    RefreshGoogleToken --> WritePromptToR2: Token refreshed
    RefreshGoogleToken --> WritePromptToR2: Token still valid

    WritePromptToR2 --> SpawnContainer: Prompt written to R2

    SpawnContainer --> OpenClawAgentLoop: Container started (DO)
    SpawnContainer --> [*]: Container failed

    OpenClawAgentLoop --> McpToolCall: Tool call needed
    OpenClawAgentLoop --> PollResponse: Agent done (wrote response to R2)

    McpToolCall --> GuardPipeline: POST /api/mcp

    state GuardPipeline {
        [*] --> ZodValidation
        ZodValidation --> RateLimitCheck: Valid
        ZodValidation --> [*]: Invalid -> 400

        RateLimitCheck --> LoopGuardCheck: Under limit
        RateLimitCheck --> [*]: Rate exceeded -> 429

        LoopGuardCheck --> ToolPolicyEval: Not looping
        LoopGuardCheck --> [*]: Blocked (5+ identical) -> 403

        ToolPolicyEval --> InjectionScan: allow/ask
        ToolPolicyEval --> [*]: deny -> 403

        InjectionScan --> [*]: Clean
        InjectionScan --> [*]: High confidence -> 403
    }

    GuardPipeline --> ToolExecute: All guards passed
    GuardPipeline --> [*]: Guard rejected

    ToolExecute --> OutputSanitization: Result returned
    ToolExecute --> OutputSanitization: Error (filtered)

    state OutputSanitization {
        [*] --> CredentialFilter
        CredentialFilter --> EntropyDetection
        EntropyDetection --> PiiScrub
        PiiScrub --> SizeCap
        SizeCap --> [*]
    }

    OutputSanitization --> AuditLog: Sanitized result

    AuditLog --> ReturnResult: SHA-256 chain (D1)

    ReturnResult --> OpenClawAgentLoop: JSON-RPC response

    PollResponse --> TelegramOutput: Response found in R2
    PollResponse --> PollResponse: Still pending (retry)
    PollResponse --> [*]: Timeout (5 min)

    TelegramOutput --> [*]: Briefing sent
```

## Phase Descriptions

| # | Phase | Component | Description |
|---|-------|-----------|-------------|
| 1 | **Input** | Worker | Telegram webhook or cron trigger hits Worker |
| 2 | **Load Skill** | Worker | Fetch skill metadata from KV, prompt from R2 |
| 3 | **Refresh Token** | Worker | Ensure Google OAuth token is fresh |
| 4 | **Write Prompt** | Worker | Write skill prompt + context to R2 session |
| 5 | **Spawn Container** | Worker (DO) | Start OpenClaw container via Durable Object |
| 6 | **Agent Loop** | Container | OpenClaw drives model <-> tool feedback loop |
| 7 | **MCP Tool Call** | Container -> Worker | Agent calls Worker's MCP endpoint |
| 8 | **Guard Pipeline** | Worker | Zod -> Rate Limit -> Loop Guard -> Policy -> Injection Scan |
| 9 | **Tool Execute** | Worker | Credential injection, execute handler |
| 10 | **Output Sanitization** | Worker | Credential filter -> Entropy -> PII -> Size cap |
| 11 | **Audit Log** | Worker (D1) | SHA-256 hash chain, append-only |
| 12 | **Return Result** | Worker -> Container | JSON-RPC response back to agent |

## Security Invariants Enforced

Each phase enforces specific security invariants:

- **Phase 8 (Guards):** Invariants #3 (tool policy), #9 (rate limiting), #11 (loop guard)
- **Phase 9 (Execute):** Invariants #1 (no creds in output), #8 (SSRF blocked)
- **Phase 10 (Sanitize):** Invariants #1 (credential filter), #10 (PII scrubbed), #5 (no creds in memory)
- **Phase 11 (Audit):** Invariants #2 (all calls audited), #7 (tamper-evident hash chain)

## HITL Confirmation Flow

When a tool's policy is `ask`, Phase 8 branches to the Telegram confirmation flow:

1. Worker sends inline keyboard to Telegram (Approve/Deny)
2. Returns `pending_confirmation` to agent
3. Agent polls `pollConfirmation()` until user responds
4. Approved -> continue to Phase 9 | Denied -> return denied result
