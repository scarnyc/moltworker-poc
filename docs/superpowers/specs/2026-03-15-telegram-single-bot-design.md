# Telegram Single-Bot Confirmation via Egress Proxy Interception

**Date**: 2026-03-15
**Status**: Draft
**Branch**: `fix/telegram-single-bot-confirmation`

## Context

Both OpenClaw and Sentinel's executor poll Telegram's `getUpdates` API with the same bot token. Telegram enforces exactly one `getUpdates` consumer per token — the second poller gets 409 Conflict. The current workaround (`deleteWebhook` + 15s backoff) only helps across restarts of the same process, not two concurrent pollers.

**Goal**: Use a single Telegram bot for both chat and confirmations with zero 409 conflicts, no OpenClaw framework modifications, and confirmation handling remaining in the trusted executor.

## Design: Transparent Egress Proxy Interception

Since all OpenClaw traffic routes through the executor's `/proxy/egress` endpoint, the executor already mediates every Telegram API call. We exploit this position to intercept `getUpdates` responses, extract confirmation callbacks, handle them in the executor, and return sanitized updates to OpenClaw.

### Key Constraint: update_id Offset Management

Telegram requires consumers to acknowledge updates by advancing the `offset` parameter. If we completely remove updates from the response array, OpenClaw never sees those `update_id` values and may not advance its offset past them — causing Telegram to re-deliver the same callbacks indefinitely.

**Solution**: Instead of stripping intercepted callbacks, **replace them with bare `{update_id: N}` stubs**. OpenClaw's offset tracker advances past all update_ids. The stub has no `message`, `callback_query`, or other payload — OpenClaw treats it as an unknown update type and ignores it. This is stateless (no offset tracking in the proxy).

### Data Flow

```
OpenClaw polls Telegram via egress proxy:
  POST /proxy/egress { url: "https://api.telegram.org/bot.../getUpdates", body: {offset, timeout} }
       │
       ▼
  Egress proxy forwards to real Telegram API (single effective poller)
       │
       ▼
  Telegram returns updates:
    [
      {update_id: 1, message: {text: "hello"}},
      {update_id: 2, callback_query: {data: "confirm:abc:approve"}},
      {update_id: 3, callback_query: {data: "commands_page_2"}},
    ]
       │
       ▼
  Egress proxy intercepts response (BEFORE credential redaction):
    1. Parse JSON response body
    2. Identify callback_query updates where data starts with "confirm:"
    3. For each matching callback:
       a. resolveConfirmation(manifestId, approved)
       b. answerCallbackQuery(callbackQueryId, "✅ Approved" / "❌ Rejected")
    4. Replace matching callbacks with bare {update_id} stubs
    5. Re-serialize JSON, then proceed to credential redaction
       │
       ▼
  OpenClaw receives sanitized updates:
    [
      {update_id: 1, message: {text: "hello"}},
      {update_id: 2},                                          ← stub (offset advances)
      {update_id: 3, callback_query: {data: "commands_page_2"}},
    ]
```

### Parallel: Confirmation Lifecycle (unchanged)

```
  OpenClaw agent calls tool
       │
       ▼
  Sentinel plugin before_tool_call → POST /confirm-only (long-polls, 330s timeout)
       │
       ▼
  Executor classifies → "confirm" → creates PendingConfirmation
       │
       ▼
  Executor sends Telegram message with ✅/❌ buttons via sendMessage
       │                                                    │
       ▼                                                    ▼
  /confirm-only blocks, waiting...           User sees buttons in same chat
       │                                                    │
       ▼                                                    ▼
  ← resolveConfirmation(id, true) ←── egress proxy intercepts callback
       │
       ▼
  /confirm-only returns {decision: "approved"}
       │
       ▼
  Plugin tells OpenClaw: proceed with tool execution
```

## Component Changes

### 1. Egress Proxy — Telegram Response Interception

**File**: `packages/executor/src/egress-proxy.ts`

Add Telegram `getUpdates` detection and response interception **before** the existing credential redaction step. Interception must happen on the raw response body to avoid credential redaction altering callback data patterns.

**Detection criteria** (all must match):
- Destination URL hostname is `api.telegram.org`
- URL path ends with `/getUpdates`
- Response status is 200
- Response body is valid JSON with `ok: true` and `result` array

**Interception logic**:
```typescript
interface TelegramUpdate {
  update_id: number;
  callback_query?: {
    id: string;
    data?: string;
    message?: { chat?: { id: number } };
  };
  [key: string]: unknown;
}

function interceptTelegramUpdates(
  updates: TelegramUpdate[],
  resolveConfirmation: ConfirmationResolver,
  telegramApi: TelegramApiCaller,
  chatId: number,
): TelegramUpdate[] {
  return updates.map(update => {
    if (!update.callback_query?.data?.startsWith("confirm:")) {
      return update; // pass through non-confirm updates unchanged
    }

    const { callback_query } = update;

    // Security: verify callback came from authorized chat
    if (callback_query.message?.chat?.id !== chatId) {
      console.warn(`[egress-telegram] SECURITY: callback from unauthorized chat ${callback_query.message?.chat?.id}`);
      return { update_id: update.update_id }; // stub (preserves offset, no resolution)
    }

    // Parse callback data: "confirm:manifestId:action"
    const parts = callback_query.data.split(":");
    if (parts.length !== 3) {
      console.warn(`[egress-telegram] Malformed callback data: ${callback_query.data}`);
      return { update_id: update.update_id }; // stub
    }

    const manifestId = parts[1];
    const action = parts[2];
    if (action !== "approve" && action !== "reject") {
      return { update_id: update.update_id }; // stub
    }

    const approved = action === "approve";
    const resolved = resolveConfirmation(manifestId, approved);

    // Answer the callback (fire-and-forget)
    telegramApi("answerCallbackQuery", {
      callback_query_id: callback_query.id,
      text: resolved
        ? (approved ? "✅ Approved" : "❌ Rejected")
        : "⚠ Action not found (may have timed out)",
      show_alert: !resolved,
    }).catch(err => {
      console.warn(`[egress-telegram] answerCallbackQuery failed: ${err}`);
    });

    return { update_id: update.update_id }; // stub — preserves offset
  });
}
```

**Integration point**: After the raw response body is read but **before** `redactAllCredentialsWithEncoding()`. The flow is:

1. Read raw response body (existing code, ~line 326)
2. **NEW**: If Telegram getUpdates detected → parse JSON, intercept callbacks, re-serialize
3. Run `redactAllCredentialsWithEncoding()` on the (possibly modified) body (existing code, ~line 338)
4. Return response to caller (existing code)

This ordering ensures credential redaction doesn't alter `confirm:manifestId:action` patterns before they're parsed.

**Updated factory signature**:
```typescript
export function createEgressProxyHandler(
  vault: CredentialVault | undefined,
  auditLogger: AuditLogger,
  bindings: EgressBinding[],
  maxResponseBytes?: number,
  telegramInterceptor?: TelegramInterceptor, // NEW
): (c: Context) => Promise<Response>
```

Where `TelegramInterceptor` is:
```typescript
export interface TelegramInterceptor {
  chatId: number;  // numeric Telegram chat ID (matches TelegramConfirmAdapter storage)
  resolveConfirmation: (manifestId: string, approved: boolean) => boolean;
  telegramApi: (method: string, params: Record<string, unknown>) => Promise<unknown>;
}
```

### Long-Poll Timeout Handling

The egress proxy has `UPSTREAM_TIMEOUT_MS = 60_000`. Telegram's `getUpdates` supports long-polling with configurable `timeout` (default 0, max ~50s). OpenClaw typically sends `timeout: 30` (30-second long-poll). The 60s upstream timeout provides 30s headroom, which is sufficient.

**If OpenClaw configures timeout > 45s**: The egress proxy should detect this and extend its upstream timeout. Implementation: parse the inbound `getUpdates` body for `timeout` field, set `UPSTREAM_TIMEOUT_MS = max(60_000, timeout * 1000 + 15_000)` for that specific request.

### 2. TelegramConfirmAdapter — Refactor to Send-Only

**File**: `packages/executor/src/telegram-confirm.ts`

**Remove**:
- `pollLoop()` method — no longer needed
- `start()` / `stop()` methods — no polling lifecycle
- `handleCallbackQuery()` — logic moved to egress proxy interceptor
- `offset` tracking — no longer polling
- 409 backoff / error recovery logic — no longer relevant
- `running` flag

**Keep**:
- `sendConfirmation(req)` — still sends messages with inline keyboard buttons
- `formatMessage(req)` — message formatting
- `telegramApi(method, body)` — generic Telegram API caller (reused by egress proxy)
- `bindResolver()` — still needed for wiring
- Constructor with vault + chatId

**Expose for egress proxy**:
- `telegramApi()` — make public so egress proxy can call `answerCallbackQuery`
- `chatId` — make public for callback validation (type: `number`, matching existing storage)

**Note**: `telegramApi()` uses `useCredential()` with dynamic import internally. This is a per-call overhead but acceptable for the low-frequency `answerCallbackQuery` calls (~1 per confirmation). The dynamic import is cached by Node.js after the first call.

### 3. Server Wiring

**File**: `packages/executor/src/server.ts`

Pass `TelegramInterceptor` to `createEgressProxyHandler`:

```typescript
const telegramInterceptor = telegramAdapter ? {
  chatId: telegramAdapter.chatId,       // number — matches interceptor type
  resolveConfirmation,
  telegramApi: (method: string, params: Record<string, unknown>) =>
    telegramAdapter.telegramApi(method, params),
} : undefined;

app.post("/proxy/egress", createEgressProxyHandler(
  vault, auditLogger, egressBindings, undefined, telegramInterceptor
));
```

### 4. Entrypoint

**File**: `packages/executor/src/entrypoint.ts`

**Remove**: `telegramAdapter.start()` call (no more independent polling).
**Keep**: Adapter creation for `sendConfirmation()` capability.

### 5. Confirm Endpoint — No Changes

**File**: `packages/executor/src/confirm-endpoint.ts`

The `/confirm-only` endpoint is unchanged. It still creates `PendingConfirmation` entries, sends Telegram messages via the adapter, and waits for resolution. The only difference is that resolution now comes from the egress proxy interceptor instead of the poll loop.

## Edge Cases

| Scenario | Behavior |
|----------|----------|
| No OpenClaw polling (executor-only deployment) | No getUpdates calls through egress → interceptor never fires → use HTTP `/confirm/:manifestId` endpoint or TUI |
| OpenClaw polls but no pending confirmations | Callbacks with unknown manifestIds are stubbed + logged as "not found" |
| Mixed updates (messages + confirm + OpenClaw callbacks) | Only `confirm:*` callbacks replaced with stubs; everything else passes through |
| All updates are confirm callbacks | All replaced with stubs → OpenClaw receives `result: [{update_id: N}, ...]` → advances offset, ignores stubs |
| getUpdates returns error (non-200) | Response passed through unmodified |
| Response body not JSON | Passed through unmodified (no interception) |
| Callback from unauthorized chat | Replaced with stub, logged as security warning, not resolved |
| Malformed callback data | Replaced with stub, logged as warning |
| answerCallbackQuery fails | Logged, non-critical; button may show as "loading" briefly |
| OpenClaw stops polling | No getUpdates calls → confirmations time out after 5 minutes (existing behavior) |
| Multiple confirm callbacks in single response | All processed; each independently resolved |
| Duplicate callback (re-delivery) | `resolveConfirmation` returns `false` (pending already deleted); stub returned; `answerCallbackQuery` sends "timed out" alert. Noisy logs but not harmful. |
| Empty `result` array | Valid Telegram API response; passed through unmodified |
| `answerCallbackQuery` from egress proxy | Goes directly via `telegramApi()` (vault-mediated fetch), NOT through the egress proxy recursively. This is correct — the executor makes a direct outbound call, not a proxied one. |

## Security Considerations

- **Trust boundary preserved**: Confirmation resolution stays in the executor (trusted process). The egress proxy runs inside the executor.
- **Chat ID validation**: Callbacks from unauthorized chats are rejected (existing security check, moved to interceptor). Chat ID is `number` type throughout.
- **Callback data validation**: Must match `confirm:manifestId:action` format with known actions
- **ManifestId existence**: `resolveConfirmation` checks the pending map — can't resolve non-existent confirmations
- **No information leakage**: Confirmation callbacks replaced with bare stubs before OpenClaw sees them
- **Credential filtering**: `redactAllCredentialsWithEncoding()` runs on the response AFTER interception. Interception operates on raw response to avoid credential redaction altering callback data patterns. Callback data (`confirm:abc:approve`) doesn't contain credential patterns, but the ordering is defensive.
- **Rate protection**: The existing per-agent rate limiter on `/proxy/egress` limits request volume. `resolveConfirmation` is O(1) Map lookup. No additional rate limiting needed for callback interception.

## Testing Strategy

### Unit Tests (egress-proxy.test.ts)
1. getUpdates response with confirm callbacks → replaced with stubs, resolution called
2. getUpdates response with non-confirm callbacks → passed through unmodified
3. getUpdates response with mixed updates → only confirm callbacks stubbed
4. All-confirm response → all stubs, valid JSON with correct update_ids
5. getUpdates error response (non-200) → passed through
6. Non-getUpdates Telegram calls (sendMessage, etc.) → no interception
7. Non-Telegram egress calls → no interception
8. Unauthorized chat ID → stubbed but not resolved
9. Malformed callback data → stubbed, logged
10. answerCallbackQuery failure → logged, non-blocking
11. No TelegramInterceptor configured → all responses pass through
12. Re-delivery of already-resolved callback → resolveConfirmation returns false, stub returned
13. Re-serialized response is valid JSON with `ok: true` and `result` array
14. Long-poll timeout: getUpdates with `timeout: 50` → upstream timeout extended

### Unit Tests (telegram-confirm.test.ts)
15. sendConfirmation still works after refactor (no pollLoop dependency)
16. formatMessage unchanged
17. telegramApi is public and callable externally
18. chatId is public and accessible

### Integration Tests
19. Full flow: /confirm-only blocks → egress proxy receives getUpdates with callback → confirmation resolves → /confirm-only returns approved
20. Timeout: no callback received → /confirm-only times out after 5 minutes (mock timers)
21. Multiple concurrent confirmations resolved independently via separate getUpdates responses

## Files to Modify

| File | Change |
|------|--------|
| `packages/executor/src/egress-proxy.ts` | Add Telegram getUpdates interception (before credential redaction) |
| `packages/executor/src/egress-proxy.test.ts` | Add 14 interception tests |
| `packages/executor/src/telegram-confirm.ts` | Remove polling, expose telegramApi/chatId as public |
| `packages/executor/src/telegram-confirm.test.ts` | Remove polling tests, update for send-only |
| `packages/executor/src/server.ts` | Wire TelegramInterceptor to egress proxy |
| `packages/executor/src/entrypoint.ts` | Remove telegramAdapter.start() |

## Out of Scope

- ag-ui protocol integration (separate wave, roadmap item)
- Full execution routing through Sentinel (depends on OpenClaw hook API)
- Webhook mode (requires inbound connections, cloud deployment)
- Two-bot-token approach (user chose single-bot)
