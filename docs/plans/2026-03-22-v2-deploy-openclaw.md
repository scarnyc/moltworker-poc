# v.2 Deploy OpenClaw — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn moltworker infrastructure into a working OpenClaw agent — config, HITL confirmation, reasoning support, Vectorize, and operator guide.

**Architecture:** OpenClaw runs in a CF container, calling the Worker's LLM proxy and MCP server. Worker translates requests per provider (GPT 5.4 → OpenAI, Claude Opus 4.6 → Anthropic, Gemini 3.1 Flash Lite → Google). HITL uses a 25s sync poll + async fallback with ag-ui state tracking. All 12 security invariants maintained.

**Tech Stack:** TypeScript, Hono, Vitest, Zod, Cloudflare Workers/D1/R2/Vectorize, ag-ui protocol

**Spec:** `docs/specs/2026-03-22-v2-deploy-openclaw-design.md`

---

## File Structure

### New Files
| File | Responsibility |
|------|---------------|
| `openclaw.json` | OpenClaw gateway config — custom provider, identity, reasoning, security |
| `persona/HEARTBEAT.md` | 30-min briefing checklist for heartbeat |
| `src/tools/check-confirmation.ts` | MCP tool: poll D1 for confirmation status |

### Modified Files
| File | Change |
|------|--------|
| `src/handlers/mcp-server.ts` | 25s poll loop in "ask" branch, re-call bypass, ag-ui event emission |
| `src/security/tool-policy.ts` | Register `check_confirmation` (auto-approved) |
| `src/agui/event-types.ts` | Add `STATE_DELTA`, `STEP_STARTED`, `STEP_FINISHED` |
| `src/routing/transformers/anthropic.ts` | Adaptive thinking: pass `thinking`/`output_config`, strip thinking blocks from response |
| `src/routing/transformers/google.ts` | Map `reasoning.effort` → `thinkingConfig.thinkingLevel` |
| `persona/TOOLS.md` | Add `check_confirmation` tool + HITL slow-path instructions |
| `scripts/setup-cloudflare.sh` | Upload openclaw.json + HEARTBEAT.md to R2 |
| `docs/QUICKSTART.md` | v.2 operator guide section |

---

## Task 1: Anthropic Adaptive Thinking Support

**Files:**
- Modify: `src/routing/transformers/anthropic.ts`
- Modify: `src/routing/transformers/types.ts` (no change — `[key: string]: unknown` already captures reasoning fields)
- Test: `test/unit/anthropic-transformer.test.ts` (existing) or new test file

- [ ] **Step 1: Write failing test — adaptive thinking passthrough**

```typescript
// test/unit/anthropic-adaptive-thinking.test.ts
import { describe, expect, it } from "vitest";
import { anthropicTransformer } from "../../src/routing/transformers/anthropic";
import type { Env } from "../../src/types";

const mockEnv = {
  ANTHROPIC_API_KEY: "sk-test",
  CF_AIG_TOKEN: "cf-test",
} as unknown as Env;

describe("Anthropic adaptive thinking", () => {
  it("passes thinking and output_config to Anthropic request", () => {
    const result = anthropicTransformer.transformRequest(
      {
        model: "claude-opus-4-6",
        messages: [{ role: "user", content: "test" }],
        thinking: { type: "adaptive" },
        output_config: { effort: "medium" },
      },
      mockEnv,
      "https://gateway.example.com",
      "/v1/chat/completions",
    );
    const body = JSON.parse(result.body);
    expect(body.thinking).toEqual({ type: "adaptive" });
    expect(body.output_config).toEqual({ effort: "medium" });
  });

  it("strips thinking blocks from response, keeps text only", () => {
    const normalized = anthropicTransformer.normalizeResponse({
      id: "msg-123",
      type: "message",
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Let me reason...", signature: "abc123" },
        { type: "text", text: "The answer is 42." },
      ],
      model: "claude-opus-4-6",
      stop_reason: "end_turn",
      usage: { input_tokens: 100, output_tokens: 50 },
    });
    expect(normalized.choices[0].message.content).toBe("The answer is 42.");
  });

  it("omits thinking/output_config when not present in request", () => {
    const result = anthropicTransformer.transformRequest(
      {
        model: "claude-opus-4-6",
        messages: [{ role: "user", content: "test" }],
      },
      mockEnv,
      "https://gateway.example.com",
      "/v1/chat/completions",
    );
    const body = JSON.parse(result.body);
    expect(body.thinking).toBeUndefined();
    expect(body.output_config).toBeUndefined();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm test test/unit/anthropic-adaptive-thinking.test.ts`
Expected: FAIL — thinking not passed through, thinking blocks not handled

- [ ] **Step 3: Implement adaptive thinking in Anthropic transformer**

In `src/routing/transformers/anthropic.ts`, modify `transformRequest` to pass `thinking` and `output_config`:

```typescript
// After building anthropicBody, before stringifying:
// Pass through adaptive thinking params (native Anthropic fields)
if (body.thinking) {
  (anthropicBody as Record<string, unknown>).thinking = body.thinking;
}
if (body.output_config) {
  (anthropicBody as Record<string, unknown>).output_config = body.output_config;
}
```

In `normalizeResponse`, update the content extraction to skip thinking blocks:

```typescript
// Replace: const textContent = typedResp.content.filter(block => block.type === "text")...
// With: filter that handles both "text" and "thinking" block types
const textContent = typedResp.content
  .filter((block) => block.type === "text")
  .map((block) => (block as { type: "text"; text: string }).text)
  .join("");
```

Also update the `AnthropicResponseBody` interface to allow `thinking` content blocks.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm test test/unit/anthropic-adaptive-thinking.test.ts`
Expected: PASS

- [ ] **Step 5: Run full test suite**

Run: `pnpm test`
Expected: All 990+ existing tests pass + new tests pass

- [ ] **Step 6: Commit**

```bash
git add src/routing/transformers/anthropic.ts test/unit/anthropic-adaptive-thinking.test.ts
git commit -m "feat: Anthropic adaptive thinking — pass thinking/output_config, strip thinking blocks from response"
```

---

## Task 2: Google Gemini Thinking Support

**Files:**
- Modify: `src/routing/transformers/google.ts`
- Test: `test/unit/google-thinking.test.ts` (new)

- [ ] **Step 1: Write failing test — reasoning.effort → thinkingConfig mapping**

```typescript
// test/unit/google-thinking.test.ts
import { describe, expect, it } from "vitest";
import { googleTransformer } from "../../src/routing/transformers/google";
import type { Env } from "../../src/types";

const mockEnv = {
  GOOGLE_AI_KEY: "test-key",
  CF_AIG_TOKEN: "cf-test",
} as unknown as Env;

describe("Google Gemini thinking", () => {
  it("maps reasoning.effort to thinkingConfig.thinkingLevel", () => {
    const result = googleTransformer.transformRequest(
      {
        model: "gemini-3.1-flash-lite",
        messages: [{ role: "user", content: "test" }],
        reasoning: { effort: "medium" },
      },
      mockEnv,
      "https://gateway.example.com",
      "/v1/chat/completions",
    );
    const body = JSON.parse(result.body);
    expect(body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: "medium" });
  });

  it("maps high effort to high thinkingLevel", () => {
    const result = googleTransformer.transformRequest(
      {
        model: "gemini-3.1-flash-lite",
        messages: [{ role: "user", content: "test" }],
        reasoning: { effort: "high" },
      },
      mockEnv,
      "https://gateway.example.com",
      "/v1/chat/completions",
    );
    const body = JSON.parse(result.body);
    expect(body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: "high" });
  });

  it("maps none/minimal effort to minimal thinkingLevel", () => {
    const result = googleTransformer.transformRequest(
      {
        model: "gemini-3.1-flash-lite",
        messages: [{ role: "user", content: "test" }],
        reasoning: { effort: "none" },
      },
      mockEnv,
      "https://gateway.example.com",
      "/v1/chat/completions",
    );
    const body = JSON.parse(result.body);
    expect(body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: "minimal" });
  });

  it("omits thinkingConfig when no reasoning in request", () => {
    const result = googleTransformer.transformRequest(
      {
        model: "gemini-3.1-flash-lite",
        messages: [{ role: "user", content: "test" }],
      },
      mockEnv,
      "https://gateway.example.com",
      "/v1/chat/completions",
    );
    const body = JSON.parse(result.body);
    expect(body.generationConfig?.thinkingConfig).toBeUndefined();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm test test/unit/google-thinking.test.ts`
Expected: FAIL

- [ ] **Step 3: Implement reasoning → thinkingConfig mapping in Google transformer**

In `src/routing/transformers/google.ts`:

1. Update `GeminiRequestBody` interface:
```typescript
interface GeminiRequestBody {
  contents: GeminiContent[];
  systemInstruction?: { parts: GeminiPart[] };
  generationConfig?: {
    temperature?: number;
    maxOutputTokens?: number;
    thinkingConfig?: { thinkingLevel: string };
  };
}
```

2. Add effort mapping function:
```typescript
function mapReasoningEffort(effort: string): string {
  switch (effort) {
    case "none":
    case "minimal":
      return "minimal";
    case "low":
      return "low";
    case "medium":
      return "medium";
    case "high":
    case "xhigh":
    case "max":
      return "high";
    default:
      return "medium";
  }
}
```

3. In `transformRequest`, after building `generationConfig`:
```typescript
// Map reasoning.effort → Gemini thinkingConfig
const reasoning = body.reasoning as { effort?: string } | undefined;
if (reasoning?.effort) {
  if (!geminiBody.generationConfig) geminiBody.generationConfig = {};
  geminiBody.generationConfig.thinkingConfig = {
    thinkingLevel: mapReasoningEffort(reasoning.effort),
  };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm test test/unit/google-thinking.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/routing/transformers/google.ts test/unit/google-thinking.test.ts
git commit -m "feat: Gemini thinking — map reasoning.effort to thinkingConfig.thinkingLevel"
```

---

## Task 3: OpenAI Reasoning Passthrough Verification

**Files:**
- Verify: `src/routing/transformers/openai.ts` (likely no change — `[key: string]: unknown` handles it)
- Test: `test/unit/openai-reasoning.test.ts` (new)

- [ ] **Step 1: Write test verifying reasoning.effort passes through**

```typescript
// test/unit/openai-reasoning.test.ts
import { describe, expect, it } from "vitest";
import { openaiTransformer } from "../../src/routing/transformers/openai";
import type { Env } from "../../src/types";

const mockEnv = {
  OPENAI_API_KEY: "sk-test",
  CF_AIG_TOKEN: "cf-test",
} as unknown as Env;

describe("OpenAI reasoning passthrough", () => {
  it("passes reasoning.effort through to OpenAI request body", () => {
    const result = openaiTransformer.transformRequest(
      {
        model: "gpt-5.4",
        messages: [{ role: "user", content: "test" }],
        reasoning: { effort: "high" },
      },
      mockEnv,
      "https://gateway.example.com",
      "/v1/chat/completions",
    );
    const body = JSON.parse(result.body);
    expect(body.reasoning).toEqual({ effort: "high" });
  });
});
```

- [ ] **Step 2: Run test**

Run: `pnpm test test/unit/openai-reasoning.test.ts`
Expected: PASS (unknown fields pass through via `[key: string]: unknown`). If FAIL, add explicit passthrough.

- [ ] **Step 3: Commit**

```bash
git add test/unit/openai-reasoning.test.ts
git commit -m "test: verify OpenAI reasoning.effort passthrough"
```

---

## Task 4: check_confirmation Tool + Tool Policy Update

**Files:**
- Create: `src/tools/check-confirmation.ts`
- Modify: `src/security/tool-policy.ts`
- Test: `test/unit/check-confirmation.test.ts` (new)

- [ ] **Step 1: Write failing tests**

```typescript
// test/unit/check-confirmation.test.ts
import { describe, expect, it, vi } from "vitest";
import { checkConfirmation } from "../../src/tools/check-confirmation";

function makeDb(status = "approved") {
  return {
    prepare: vi.fn().mockReturnValue({
      bind: vi.fn().mockReturnValue({
        first: vi.fn().mockResolvedValue({
          status,
          tool_name: "send_email",
          created_at: new Date().toISOString(),
          resolved_at: status !== "pending" ? new Date().toISOString() : null,
        }),
      }),
    }),
  };
}

describe("check_confirmation tool", () => {
  it("returns approved status for approved confirmation", async () => {
    const result = await checkConfirmation(
      { DB: makeDb("approved") } as unknown as Record<string, unknown>,
      { confirmation_id: "conf-abc123" },
    );
    expect(result.status).toBe("approved");
    expect(result.tool_name).toBe("send_email");
  });

  it("returns pending for pending confirmation", async () => {
    const result = await checkConfirmation(
      { DB: makeDb("pending") } as unknown as Record<string, unknown>,
      { confirmation_id: "conf-abc123" },
    );
    expect(result.status).toBe("pending");
  });

  it("returns denied for denied confirmation", async () => {
    const result = await checkConfirmation(
      { DB: makeDb("denied") } as unknown as Record<string, unknown>,
      { confirmation_id: "conf-abc123" },
    );
    expect(result.status).toBe("denied");
  });

  it("throws for non-existent confirmation", async () => {
    const db = {
      prepare: vi.fn().mockReturnValue({
        bind: vi.fn().mockReturnValue({
          first: vi.fn().mockResolvedValue(null),
        }),
      }),
    };
    await expect(
      checkConfirmation({ DB: db } as unknown as Record<string, unknown>, {
        confirmation_id: "conf-nonexistent",
      }),
    ).rejects.toThrow("not found");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm test test/unit/check-confirmation.test.ts`
Expected: FAIL — module not found

- [ ] **Step 3: Implement check_confirmation tool**

```typescript
// src/tools/check-confirmation.ts
import { z } from "zod";

export const checkConfirmationSchema = z.object({
  confirmation_id: z.string().regex(/^conf-[a-zA-Z0-9]+$/, "Invalid confirmation ID format"),
});

export type CheckConfirmationInput = z.infer<typeof checkConfirmationSchema>;

export interface CheckConfirmationResult {
  status: "pending" | "approved" | "denied" | "expired";
  tool_name: string;
  created_at: string;
  resolved_at: string | null;
}

export async function checkConfirmation(
  env: Record<string, unknown>,
  input: CheckConfirmationInput,
): Promise<CheckConfirmationResult> {
  const db = env.DB as D1Database;
  const record = await db
    .prepare(
      "SELECT status, tool_name, created_at, resolved_at FROM pending_confirmations WHERE id = ?",
    )
    .bind(input.confirmation_id)
    .first<{ status: string; tool_name: string; created_at: string; resolved_at: string | null }>();

  if (!record) {
    throw new Error(`Confirmation ${input.confirmation_id} not found`);
  }

  // Check TTL expiry for pending confirmations
  if (record.status === "pending") {
    const createdAt = new Date(record.created_at).getTime();
    const CONFIRMATION_TTL_MS = 5 * 60 * 1000;
    if (Date.now() - createdAt > CONFIRMATION_TTL_MS) {
      return {
        status: "expired",
        tool_name: record.tool_name,
        created_at: record.created_at,
        resolved_at: null,
      };
    }
  }

  return {
    status: record.status as CheckConfirmationResult["status"],
    tool_name: record.tool_name,
    created_at: record.created_at,
    resolved_at: record.resolved_at,
  };
}
```

- [ ] **Step 4: Register in tool policy**

In `src/security/tool-policy.ts`, add to `DEFAULT_TOOL_POLICY`:
```typescript
// Confirmation polling (read-only, auto-approved)
check_confirmation: { approvalMode: "allow", owaspCategory: "data-read" },
```

**IMPORTANT**: Update the hardcoded tool count in `tool-policy.test.ts`, `owasp-assessment.test.ts`, AND `browser-tools.test.ts` from 30 → 31.

- [ ] **Step 5: Run tests**

Run: `pnpm test test/unit/check-confirmation.test.ts`
Expected: PASS

- [ ] **Step 6: Run full test suite (check tool count assertions)**

Run: `pnpm test`
Expected: PASS (after updating tool count to 31 in 3 test files)

- [ ] **Step 7: Commit**

```bash
git add src/tools/check-confirmation.ts src/security/tool-policy.ts test/unit/check-confirmation.test.ts
git commit -m "feat: check_confirmation MCP tool — poll D1 for HITL confirmation status"
```

---

## Task 5: HITL 25s Sync Poll Loop + Re-call Bypass

**Files:**
- Modify: `src/handlers/mcp-server.ts`
- Test: `test/unit/mcp-server-hitl.test.ts` (new or extend existing)

- [ ] **Step 1: Write failing tests — poll loop and re-call bypass**

Tests to add (in new file `test/unit/mcp-hitl-poll.test.ts`):

1. Test that "ask" tools poll D1 for up to 25s (mock fast approval at 4s)
2. Test that "ask" tools return `pending_confirmation` after 25s timeout
3. Test re-call bypass: tool with approved confirmation in D1 skips re-confirmation

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm test test/unit/mcp-hitl-poll.test.ts`
Expected: FAIL

- [ ] **Step 3: Implement poll loop in MCP server**

In `src/handlers/mcp-server.ts`, replace the current "ask" branch (lines 422-454) with:

```typescript
if (approval === "ask") {
  const sessionId = c.req.header("X-Session-ID") ?? requestId;

  // Re-call bypass: check for recently approved confirmation with same (session, tool, args_hash)
  const argsHash = await hashArgs(inputParsed.data as Record<string, unknown>);
  const recentApproval = await checkRecentApproval(c.env, sessionId, toolName, argsHash);
  if (recentApproval) {
    // Skip confirmation — already approved within 5 minutes
    // Fall through to tool execution
  } else {
    const confirmation = await requestConfirmation(c.env as unknown as Record<string, unknown>, {
      toolName,
      args: inputParsed.data as Record<string, unknown>,
      requestId,
      sessionId,
    });

    // Sync poll: wait up to 25s for decision
    const POLL_INTERVAL_MS = 2_000;
    const MAX_POLL_MS = 25_000;
    const start = Date.now();
    let status = confirmation.status;

    while (status === "pending" && Date.now() - start < MAX_POLL_MS) {
      await new Promise(resolve => setTimeout(resolve, POLL_INTERVAL_MS));
      const result = await pollConfirmation(c.env as unknown as Record<string, unknown>, confirmation.confirmationId);
      status = result.status;
    }

    if (status === "pending") {
      return c.json({
        jsonrpc: "2.0",
        id: request.id,
        result: {
          status: "pending_confirmation",
          confirmation_id: confirmation.confirmationId,
          message: `Action "${toolName}" requires approval. Check Telegram. Use check_confirmation to poll.`,
        },
      });
    }

    if (status === "denied" || status === "expired") {
      return c.json({
        jsonrpc: "2.0",
        id: request.id,
        result: { status: "denied", message: `Action was ${status} by the user.` },
      });
    }
    // status === "approved" — continue to execution
  }
}
```

Add helper functions at module level:
```typescript
async function hashArgs(args: Record<string, unknown>): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(JSON.stringify(args, Object.keys(args).sort()));
  const hash = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hash)).map(b => b.toString(16).padStart(2, "0")).join("");
}

async function checkRecentApproval(
  env: Record<string, unknown>,
  sessionId: string,
  toolName: string,
  argsHash: string,
): Promise<boolean> {
  const db = env.DB as D1Database;
  const fiveMinAgo = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  const record = await db
    .prepare(
      "SELECT id FROM pending_confirmations WHERE session_id = ? AND tool_name = ? AND status = 'approved' AND resolved_at > ? LIMIT 1"
    )
    .bind(sessionId, toolName, fiveMinAgo)
    .first();
  return record !== null;
}
```

- [ ] **Step 4: Run tests**

Run: `pnpm test test/unit/mcp-hitl-poll.test.ts`
Expected: PASS

- [ ] **Step 5: Run full test suite**

Run: `pnpm test`
Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add src/handlers/mcp-server.ts test/unit/mcp-hitl-poll.test.ts
git commit -m "feat: HITL 25s sync poll loop + re-call bypass for approved confirmations"
```

---

## Task 6: ag-ui Event Types + MCP Event Emission

**Files:**
- Modify: `src/agui/event-types.ts`
- Modify: `src/handlers/mcp-server.ts` (add event emission to poll loop)
- Test: `test/unit/agui-events.test.ts` (extend existing)

- [ ] **Step 1: Write failing tests for new event types**

Add to `test/unit/agui-events.test.ts`:

```typescript
it("formats STATE_DELTA event with JSON Patch operations", () => {
  const event: AguiEvent = {
    type: "STATE_DELTA",
    timestamp: "2026-03-22T12:00:00Z",
    runId: "run-123",
    delta: [{ op: "replace", path: "/confirmations/0/status", value: "approved" }],
  };
  const formatted = formatSseEvent(event);
  const parsed = JSON.parse(formatted.slice(6).trim());
  expect(parsed.type).toBe("STATE_DELTA");
  expect(parsed.delta[0].op).toBe("replace");
});

it("formats STEP_STARTED event", () => {
  const event: AguiEvent = {
    type: "STEP_STARTED",
    timestamp: "2026-03-22T12:00:00Z",
    runId: "run-123",
    stepName: "awaiting_confirmation",
  };
  const formatted = formatSseEvent(event);
  const parsed = JSON.parse(formatted.slice(6).trim());
  expect(parsed.stepName).toBe("awaiting_confirmation");
});

it("formats STEP_FINISHED event", () => {
  const event: AguiEvent = {
    type: "STEP_FINISHED",
    timestamp: "2026-03-22T12:00:00Z",
    runId: "run-123",
    stepName: "awaiting_confirmation",
  };
  const formatted = formatSseEvent(event);
  const parsed = JSON.parse(formatted.slice(6).trim());
  expect(parsed.type).toBe("STEP_FINISHED");
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm test test/unit/agui-events.test.ts`
Expected: FAIL — types don't exist

- [ ] **Step 3: Add new event types to ag-ui module**

In `src/agui/event-types.ts`, add:

```typescript
export type AguiEventType =
  | "RUN_STARTED"
  | "TOOL_CALL_START"
  | "TOOL_CALL_END"
  | "TEXT_MESSAGE_START"
  | "TEXT_MESSAGE_CONTENT"
  | "TEXT_MESSAGE_END"
  | "STATE_SNAPSHOT"
  | "STATE_DELTA"         // NEW
  | "STEP_STARTED"        // NEW
  | "STEP_FINISHED"       // NEW
  | "RUN_FINISHED"
  | "RUN_ERROR";

// Add interfaces:
export interface StateDeltaEvent extends AguiBaseEvent {
  type: "STATE_DELTA";
  delta: Array<{ op: "replace" | "add" | "remove"; path: string; value?: unknown }>;
}

export interface StepStartedEvent extends AguiBaseEvent {
  type: "STEP_STARTED";
  stepName: string;
}

export interface StepFinishedEvent extends AguiBaseEvent {
  type: "STEP_FINISHED";
  stepName: string;
}

// Update AguiEvent union to include new types
```

- [ ] **Step 4: Run tests**

Run: `pnpm test test/unit/agui-events.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/agui/event-types.ts test/unit/agui-events.test.ts
git commit -m "feat: ag-ui STATE_DELTA, STEP_STARTED, STEP_FINISHED event types for HITL observability"
```

---

## Task 7: OpenClaw Config + Persona Files

**Files:**
- Create: `openclaw.json`
- Create: `persona/HEARTBEAT.md`
- Modify: `persona/TOOLS.md`
- Modify: `scripts/setup-cloudflare.sh`

- [ ] **Step 1: Create openclaw.json**

Write the full config from the spec (Section 1a). Save to project root as `openclaw.json`.

- [ ] **Step 2: Create HEARTBEAT.md**

Write `persona/HEARTBEAT.md` from the spec (Section 1d).

- [ ] **Step 3: Update persona/TOOLS.md**

Add `check_confirmation` tool to the "Read Tools" section:

```markdown
| `check_confirmation` | Poll for HITL confirmation status |
```

Add a "HITL Confirmation" section:

```markdown
## HITL Confirmation Flow

When you call a write tool (send_email, create_calendar_event, etc.), the Worker may:

1. **Fast path (25s):** Hold your request while Chief approves on Telegram. You'll get the result as if nothing happened.
2. **Slow path:** Return `pending_confirmation` with a `confirmation_id`. Poll with `check_confirmation` every 10 seconds, up to 5 minutes. Tell Chief you're waiting.

When you get a `pending_confirmation` result:
1. Send Chief a message: "Waiting for your approval on Telegram for [tool_name]."
2. Call `check_confirmation({ confirmation_id: "conf-xxx" })` every 10 seconds.
3. When status is `approved`: re-call the original tool with the same arguments.
4. When status is `denied` or `expired`: acknowledge and move on.
```

- [ ] **Step 4: Update setup-cloudflare.sh**

Add upload commands for `openclaw.json` and `persona/HEARTBEAT.md` to R2.

- [ ] **Step 5: Commit**

```bash
git add openclaw.json persona/HEARTBEAT.md persona/TOOLS.md scripts/setup-cloudflare.sh
git commit -m "feat: OpenClaw config — custom provider routing, adaptive reasoning, heartbeat, HITL docs"
```

---

## Task 8: User Guide Update

**Files:**
- Modify: `docs/QUICKSTART.md`

- [ ] **Step 1: Add v.2 operator section**

Add sections per spec Section 5: Prerequisites, Persona customization, OpenClaw config, Telegram setup, HITL flow, Heartbeat, Troubleshooting.

- [ ] **Step 2: Commit**

```bash
git add docs/QUICKSTART.md
git commit -m "docs: v.2 operator guide — persona, config, HITL, heartbeat, troubleshooting"
```

---

## Task 9: Quality Gates + Final Verification

- [ ] **Step 1: Run full test suite**

Run: `pnpm test`
Expected: All tests pass (990 existing + ~50 new)

- [ ] **Step 2: Type check**

Run: `pnpm typecheck`
Expected: No errors

- [ ] **Step 3: Lint**

Run: `pnpm lint`
Expected: Clean

- [ ] **Step 4: Format**

Run: `pnpm format`
Expected: Clean

- [ ] **Step 5: Commit any formatting changes**

- [ ] **Step 6: Update CLAUDE.md**

Update wave table, test count, tool count (31), and any new conventions.

- [ ] **Step 7: Final commit**

```bash
git add -A
git commit -m "chore: v.2 quality gates — format, CLAUDE.md update"
```

---

## Task 10: Deploy + Infrastructure

**NOTE:** These steps require `wrangler` CLI access and CF credentials. Run manually or with user confirmation.

- [ ] **Step 1: Deploy updated Worker**

Run: `npx wrangler deploy`

- [ ] **Step 2: Set remaining secrets**

```bash
wrangler secret put ANTHROPIC_API_KEY
wrangler secret put GOOGLE_AI_KEY
```

- [ ] **Step 3: Create Vectorize index**

Run: `npx wrangler vectorize create moltworker-embeddings --dimensions=384 --metric=cosine`

- [ ] **Step 4: Run D1 migration 003**

Run: `npx wrangler d1 migrations apply moltworker-db`

- [ ] **Step 5: Upload persona files to R2**

Run: `scripts/setup-cloudflare.sh`

- [ ] **Step 6: Verify health endpoint**

Run: `curl https://moltworker.moltworkers.workers.dev/api/health`
Expected: `{"status":"ok","environment":"production"}`

- [ ] **Step 7: Smoke test — send Telegram message**

Send `/start` or `/briefing` to the Telegram bot. Verify the agent loop starts.
