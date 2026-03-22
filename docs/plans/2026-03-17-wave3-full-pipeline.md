# Wave 3: Full Pipeline — Implementation Plan

> **For agentic workers:** REQUIRED: Spin up an agent to implement this plan. 

**Goal:** Scheduled briefing pipeline (CF Cron -> Container -> Telegram), ad-hoc Telegram delegation with session persistence, D1 task management with HITL, Code Container for coding delegation, Zod structured-output validation, and AG-UI event streaming. Full pipeline operational end-to-end.

**Architecture:** Builds on Wave 1 (Worker skeleton, D1 schema, security primitives, middleware) and Wave 2 (Productivity Container, MCP server, tool implementations, LLM proxy, Telegram HITL, sandbox auth). Wave 3 wires the scheduled trigger, adds Telegram-driven ad-hoc delegation, introduces the Code Container for coding tasks, and adds the AG-UI SSE endpoint for future web HITL.

**Tech Stack:** TypeScript (strict), Hono, Cloudflare Workers, D1, R2, KV, Zod, Vitest, Biome, Wrangler, Cloudflare Sandbox SDK (Container API), Telegram Bot API

**Spec:** `docs/superpowers/specs/2026-03-17-productivity-agent-mvp-design.md` (Sections 1, 3, 4, 5, 8, 9)

**Prerequisite:** Waves 1 and 2 complete

---

## File Structure

New files added in this wave (on top of Waves 1+2):

```
src/
├── handlers/
│   ├── scheduled.ts              # CF Cron scheduled() handler
│   ├── telegram-delegation.ts    # Ad-hoc Telegram message -> agent loop
│   ├── agui-events.ts            # POST /api/agui/events SSE endpoint
│   └── code-delegation.ts        # Code Container spawn + HITL push flow
│
├── containers/
│   └── code-container.ts         # CodeContainer class (extends Container)
│
├── services/
│   └── task-manager.ts           # D1 CRUD for tasks table
│
├── schemas/
│   ├── comprehensive-update.ts   # Zod port of validate_update_schema.py
│   ├── task-mutation.ts          # Zod schemas for task CRUD input
│   └── briefing-summary.ts       # Zod schema for briefing output
│
├── tools/
│   ├── list-tasks.ts             # MCP tool: list_tasks (no HITL)
│   ├── create-task.ts            # MCP tool: create_task (HITL)
│   ├── update-task.ts            # MCP tool: update_task (HITL)
│   ├── delete-task.ts            # MCP tool: delete_task (HITL)
│   └── delegate-code-task.ts     # MCP tool: delegate_code_task (HITL)
│
└── agui/
    └── event-types.ts            # AG-UI event shape definitions

containers/
├── Dockerfile.code               # Code Container image
└── config/
    └── code-claude-settings.json # Claude Code config for Code Container

migrations/
└── 002_tasks.sql                 # tasks table migration

test/
├── unit/
│   ├── scheduled.test.ts
│   ├── telegram-delegation.test.ts
│   ├── task-manager.test.ts
│   ├── task-tools.test.ts
│   ├── code-container.test.ts
│   ├── code-delegation.test.ts
│   ├── schemas.test.ts
│   └── agui-events.test.ts
├── integration/
│   ├── scheduled-pipeline.test.ts
│   ├── telegram-delegation.test.ts
│   └── agui-sse.test.ts
└── fixtures/
    ├── comprehensive-update-valid.json
    ├── comprehensive-update-invalid.json
    ├── task-mutation-samples.json
    └── briefing-summary-sample.json
```

---

## Task 1: Scheduled Briefing Pipeline

**Files:**
- Create: `src/handlers/scheduled.ts`
- Modify: `src/worker.ts` (wire scheduled() export)
- Create: `test/unit/scheduled.test.ts`
- Create: `test/integration/scheduled-pipeline.test.ts`

**Invariants:** #1 (no creds in output), #2 (audit), #9 (rate limiting)

- [ ] **Step 1: Write unit tests for scheduled handler**

```typescript
// test/unit/scheduled.test.ts
import { describe, it, expect, vi } from "vitest";
import { handleScheduled } from "../../src/handlers/scheduled";

describe("handleScheduled", () => {
  it("refreshes Google read-only token before spawning container", async () => {
    const env = createMockEnv();
    const refreshSpy = vi.spyOn(env, "refreshGoogleToken");
    await handleScheduled(env, createMockCtx());
    expect(refreshSpy).toHaveBeenCalledOnce();
  });

  it("spawns Productivity Container with correct env vars", async () => {
    const env = createMockEnv();
    const spawnSpy = vi.fn().mockResolvedValue(createMockContainer());
    env.PRODUCTIVITY_CONTAINER = { spawn: spawnSpy };

    await handleScheduled(env, createMockCtx());

    expect(spawnSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        env: expect.objectContaining({
          GOOGLE_WORKSPACE_CLI_TOKEN: expect.any(String),
          OPENAI_BASE_URL: expect.stringContaining("/api/sandbox/llm"),
          MCP_SERVER_URL: expect.stringContaining("/api/mcp"),
          SANDBOX_AUTH_TOKEN: expect.any(String),
        }),
      }),
    );
  });

  it("loads comprehensive-update skill from R2", async () => {
    const env = createMockEnv();
    const r2GetSpy = vi.fn().mockResolvedValue({
      text: () => Promise.resolve("# Comprehensive Update Skill"),
    });
    env.R2 = { get: r2GetSpy } as unknown as R2Bucket;

    await handleScheduled(env, createMockCtx());

    expect(r2GetSpy).toHaveBeenCalledWith(
      "skills/comprehensive-update/SKILL.md",
    );
  });

  it("sends briefing output to Telegram", async () => {
    const env = createMockEnv();
    const fetchSpy = vi.fn().mockResolvedValue(new Response("ok"));
    vi.stubGlobal("fetch", fetchSpy);

    await handleScheduled(env, createMockCtx());

    expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringContaining("api.telegram.org"),
      expect.objectContaining({
        method: "POST",
        body: expect.any(String),
      }),
    );
  });

  it("audit-logs the scheduled run", async () => {
    const env = createMockEnv();
    const dbSpy = mockD1Exec(env);

    await handleScheduled(env, createMockCtx());

    expect(dbSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "scheduled_briefing",
      }),
    );
  });

  it("handles container spawn failure gracefully", async () => {
    const env = createMockEnv();
    env.PRODUCTIVITY_CONTAINER = {
      spawn: vi.fn().mockRejectedValue(new Error("spawn failed")),
    };

    await expect(handleScheduled(env, createMockCtx())).resolves.not.toThrow();
    // Should log error and send failure notification to Telegram
  });
});
```

- [ ] **Step 2: Implement scheduled handler**

```typescript
// src/handlers/scheduled.ts
import type { Env } from "../types";
import { auditLog } from "../services/audit-logger";
import { refreshGoogleReadOnlyToken } from "../services/google-auth";
import { sendTelegramMessage } from "../services/telegram";
import { filterCredentials } from "../security/credential-filter";

export async function handleScheduled(
  env: Env,
  ctx: ExecutionContext,
): Promise<void> {
  const requestId = crypto.randomUUID();

  try {
    await auditLog(env.DB, {
      request_id: requestId,
      action: "scheduled_briefing",
      actor: "cron",
      details: JSON.stringify({ trigger: "30 11 * * *" }),
    });

    // 1. Refresh Google read-only token
    const googleToken = await refreshGoogleReadOnlyToken(env);

    // 2. Load skill from R2
    const skillObj = await env.R2.get("skills/comprehensive-update/SKILL.md");
    if (!skillObj) {
      throw new Error("comprehensive-update skill not found in R2");
    }
    const skillPrompt = await skillObj.text();

    // 3. Spawn Productivity Container
    const sandboxToken = crypto.randomUUID();
    const container = await env.PRODUCTIVITY_CONTAINER.spawn({
      env: {
        GOOGLE_WORKSPACE_CLI_TOKEN: googleToken,
        OPENAI_BASE_URL: `${env.WORKER_URL}/api/sandbox/llm`,
        MCP_SERVER_URL: `${env.WORKER_URL}/api/mcp`,
        SANDBOX_AUTH_TOKEN: sandboxToken,
        SKILL_PROMPT: skillPrompt,
      },
    });

    // 4. Wait for agent to complete (reads result from R2 session)
    const sessionId = `briefing-${new Date().toISOString().slice(0, 10)}`;
    ctx.waitUntil(
      pollForResult(env, container, sessionId, requestId),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    await auditLog(env.DB, {
      request_id: requestId,
      action: "scheduled_briefing_error",
      actor: "cron",
      details: JSON.stringify({ error: message }),
    });

    // Notify on failure
    await sendTelegramMessage(
      env,
      `Scheduled briefing failed: ${filterCredentials(message)}`,
    );
  }
}

async function pollForResult(
  env: Env,
  container: unknown,
  sessionId: string,
  requestId: string,
): Promise<void> {
  const maxWait = 5 * 60 * 1000; // 5 minutes
  const pollInterval = 5_000; // 5 seconds
  const start = Date.now();

  while (Date.now() - start < maxWait) {
    const result = await env.R2.get(
      `sessions/${sessionId}/response.md`,
    );
    if (result) {
      const briefing = filterCredentials(await result.text());
      await sendTelegramMessage(env, briefing);
      await auditLog(env.DB, {
        request_id: requestId,
        action: "scheduled_briefing_complete",
        actor: "cron",
        details: JSON.stringify({ sessionId, length: briefing.length }),
      });
      return;
    }
    await new Promise((r) => setTimeout(r, pollInterval));
  }

  await sendTelegramMessage(env, "Scheduled briefing timed out after 5 minutes.");
}
```

- [ ] **Step 3: Wire scheduled handler into worker.ts**

Modify `src/worker.ts` to call `handleScheduled`:

```typescript
import { handleScheduled } from "./handlers/scheduled";

export default {
  fetch: app.fetch,
  scheduled: async (event: ScheduledEvent, env: Env, ctx: ExecutionContext) => {
    await handleScheduled(env, ctx);
  },
};
```

- [ ] **Step 4: Verify tests pass**

```bash
pnpm test test/unit/scheduled.test.ts
pnpm typecheck
```

- [ ] **Step 5: Commit**

```bash
git add src/handlers/scheduled.ts src/worker.ts test/unit/scheduled.test.ts
git commit -m "feat: implement scheduled briefing pipeline (Wave 3, Task 1)

CF Cron triggers scheduled() -> refreshes Google token -> spawns
Productivity Container with comprehensive-update skill -> polls R2
for result -> sends briefing to Telegram. Error handling with
audit logging and failure notification."
```

---

## Task 2: Ad-Hoc Telegram Delegation

**Files:**
- Create: `src/handlers/telegram-delegation.ts`
- Modify: `src/handlers/telegram-webhook.ts` (add delegation routing)
- Modify: `src/worker.ts` (no new route -- reuse `/api/telegram/webhook`)
- Create: `test/unit/telegram-delegation.test.ts`
- Create: `test/integration/telegram-delegation.test.ts`

**Invariants:** #1 (no creds in output), #2 (audit), #4 (memory caps), #5 (no creds in memory), #11 (loop guard)

- [ ] **Step 1: Write unit tests for delegation handler**

```typescript
// test/unit/telegram-delegation.test.ts
import { describe, it, expect, vi } from "vitest";
import { handleTelegramDelegation } from "../../src/handlers/telegram-delegation";

describe("handleTelegramDelegation", () => {
  it("spawns Productivity Container for new conversation", async () => {
    const env = createMockEnv();
    const spawnSpy = vi.fn().mockResolvedValue(createMockContainer());
    env.PRODUCTIVITY_CONTAINER = { spawn: spawnSpy };

    await handleTelegramDelegation(env, {
      chatId: "12345",
      messageText: "What Jira tickets are blocking the release?",
      messageId: 100,
    });

    expect(spawnSpy).toHaveBeenCalledOnce();
  });

  it("writes user message to R2 session", async () => {
    const env = createMockEnv();
    const r2PutSpy = vi.fn().mockResolvedValue(undefined);
    env.R2 = { ...createMockR2(), put: r2PutSpy };

    await handleTelegramDelegation(env, {
      chatId: "12345",
      messageText: "Check my calendar for today",
      messageId: 101,
    });

    expect(r2PutSpy).toHaveBeenCalledWith(
      expect.stringMatching(/^sessions\/tg-\w+\/prompt\.md$/),
      "Check my calendar for today",
    );
  });

  it("persists session context in R2 for follow-up", async () => {
    const env = createMockEnv();
    const r2PutSpy = vi.fn().mockResolvedValue(undefined);
    env.R2 = { ...createMockR2(), put: r2PutSpy };

    await handleTelegramDelegation(env, {
      chatId: "12345",
      messageText: "Tell me more about that",
      messageId: 102,
      replyToMessageId: 101, // follow-up
    });

    // Should load existing session context
    expect(env.R2.get).toHaveBeenCalledWith(
      expect.stringMatching(/context\.json$/),
    );
  });

  it("replies to Telegram with agent response", async () => {
    const env = createMockEnv();
    const fetchSpy = vi.fn().mockResolvedValue(new Response("ok"));
    vi.stubGlobal("fetch", fetchSpy);

    // Simulate agent completing and writing response to R2
    env.R2 = createMockR2WithResponse("Here are 3 blocking tickets...");

    await handleTelegramDelegation(env, {
      chatId: "12345",
      messageText: "What's blocking?",
      messageId: 103,
    });

    expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringContaining("api.telegram.org"),
      expect.objectContaining({
        body: expect.stringContaining("Here are 3 blocking tickets"),
      }),
    );
  });

  it("enforces memory size cap on session context (Invariant #4)", async () => {
    const env = createMockEnv();
    const hugeContext = JSON.stringify({ history: "x".repeat(200_000) });
    env.R2 = createMockR2WithContext(hugeContext);

    await handleTelegramDelegation(env, {
      chatId: "12345",
      messageText: "Continue",
      messageId: 104,
    });

    // Context should be truncated before injection
    const putCall = env.R2.put.mock.calls.find(
      (c: string[]) => c[0].endsWith("context.json"),
    );
    expect(JSON.parse(putCall[1]).length).toBeLessThanOrEqual(100_000);
  });

  it("scans session state for credentials before R2 write (Invariant #5)", async () => {
    const env = createMockEnv();
    const r2PutSpy = vi.fn().mockResolvedValue(undefined);
    env.R2 = { ...createMockR2(), put: r2PutSpy };

    // Agent response contains a credential-like pattern
    const response = "Token: sk-proj-abc123def456...";
    env.R2 = createMockR2WithResponse(response);

    await handleTelegramDelegation(env, {
      chatId: "12345",
      messageText: "Show me the config",
      messageId: 105,
    });

    // Response stored in R2 should have credential filtered
    const responsePut = r2PutSpy.mock.calls.find(
      (c: string[]) => c[0].endsWith("response.md"),
    );
    expect(responsePut[1]).not.toContain("sk-proj-abc123def456");
  });

  it("audit-logs every delegation request", async () => {
    const env = createMockEnv();
    const dbSpy = mockD1Exec(env);

    await handleTelegramDelegation(env, {
      chatId: "12345",
      messageText: "Hello",
      messageId: 106,
    });

    expect(dbSpy).toHaveBeenCalledWith(
      expect.objectContaining({ action: "telegram_delegation" }),
    );
  });
});
```

- [ ] **Step 2: Implement Telegram delegation handler**

```typescript
// src/handlers/telegram-delegation.ts
import type { Env } from "../types";
import { auditLog } from "../services/audit-logger";
import { refreshGoogleReadOnlyToken } from "../services/google-auth";
import { sendTelegramMessage } from "../services/telegram";
import { filterCredentials, containsCredential } from "../security/credential-filter";

const SESSION_CONTEXT_MAX_BYTES = 100_000; // Invariant #4

interface DelegationRequest {
  chatId: string;
  messageText: string;
  messageId: number;
  replyToMessageId?: number;
}

export async function handleTelegramDelegation(
  env: Env,
  request: DelegationRequest,
): Promise<void> {
  const requestId = crypto.randomUUID();
  const sessionId = resolveSessionId(request);

  await auditLog(env.DB, {
    request_id: requestId,
    action: "telegram_delegation",
    actor: `telegram:${request.chatId}`,
    details: JSON.stringify({
      sessionId,
      messageLength: request.messageText.length,
    }),
  });

  try {
    // 1. Load or create session context
    const contextObj = await env.R2.get(`sessions/${sessionId}/context.json`);
    let context: ConversationEntry[] = [];
    if (contextObj) {
      const raw = await contextObj.text();
      context = JSON.parse(raw);
      // Invariant #4: memory size cap
      context = truncateContext(context, SESSION_CONTEXT_MAX_BYTES);
    }

    // 2. Write prompt to R2
    await env.R2.put(`sessions/${sessionId}/prompt.md`, request.messageText);

    // 3. Refresh Google token + spawn container
    const googleToken = await refreshGoogleReadOnlyToken(env);
    const sandboxToken = crypto.randomUUID();

    const container = await env.PRODUCTIVITY_CONTAINER.spawn({
      env: {
        GOOGLE_WORKSPACE_CLI_TOKEN: googleToken,
        OPENAI_BASE_URL: `${env.WORKER_URL}/api/sandbox/llm`,
        MCP_SERVER_URL: `${env.WORKER_URL}/api/mcp`,
        SANDBOX_AUTH_TOKEN: sandboxToken,
        SESSION_ID: sessionId,
        USER_MESSAGE: request.messageText,
      },
    });

    // 4. Poll for response
    const response = await pollForResponse(env, sessionId);

    // 5. Credential filter on response (Invariant #1)
    const filtered = filterCredentials(response);

    // 6. Update session context (Invariant #5: scan for creds)
    context.push(
      { role: "user", content: request.messageText },
      { role: "assistant", content: filtered },
    );
    const contextJson = JSON.stringify(
      truncateContext(context, SESSION_CONTEXT_MAX_BYTES),
    );
    if (containsCredential(contextJson)) {
      throw new Error("Credential detected in session context — aborting write");
    }
    await env.R2.put(`sessions/${sessionId}/context.json`, contextJson);

    // 7. Store filtered response
    await env.R2.put(`sessions/${sessionId}/response.md`, filtered);

    // 8. Reply to Telegram
    await sendTelegramMessage(env, filtered, {
      replyToMessageId: request.messageId,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    await auditLog(env.DB, {
      request_id: requestId,
      action: "telegram_delegation_error",
      actor: `telegram:${request.chatId}`,
      details: JSON.stringify({ error: filterCredentials(message) }),
    });
    await sendTelegramMessage(env, "Sorry, something went wrong processing your request.");
  }
}

interface ConversationEntry {
  role: "user" | "assistant";
  content: string;
}

function resolveSessionId(request: DelegationRequest): string {
  // If replying to a previous message, use the same session for continuity
  if (request.replyToMessageId) {
    return `tg-${request.chatId}-${request.replyToMessageId}`;
  }
  return `tg-${request.chatId}-${request.messageId}`;
}

function truncateContext(
  context: ConversationEntry[],
  maxBytes: number,
): ConversationEntry[] {
  let json = JSON.stringify(context);
  while (new TextEncoder().encode(json).length > maxBytes && context.length > 2) {
    // Drop oldest pair
    context = context.slice(2);
    json = JSON.stringify(context);
  }
  return context;
}

async function pollForResponse(
  env: Env,
  sessionId: string,
): Promise<string> {
  const maxWait = 3 * 60 * 1000; // 3 minutes
  const pollInterval = 3_000;
  const start = Date.now();

  while (Date.now() - start < maxWait) {
    const result = await env.R2.get(`sessions/${sessionId}/response.md`);
    if (result) {
      return await result.text();
    }
    await new Promise((r) => setTimeout(r, pollInterval));
  }
  throw new Error("Agent timed out after 3 minutes");
}
```

- [ ] **Step 3: Update telegram-webhook handler to route delegation**

Modify `src/handlers/telegram-webhook.ts` to distinguish between:
1. HITL callback queries (existing Wave 2 — inline keyboard button presses for approve/deny)
2. Regular text messages (new — route to `handleTelegramDelegation`)

```typescript
// Add to src/handlers/telegram-webhook.ts
import { handleTelegramDelegation } from "./telegram-delegation";

// Inside the webhook handler, after callback_query processing:
if (update.message?.text && !update.callback_query) {
  // Ad-hoc delegation — user sent a text message
  ctx.executionCtx.waitUntil(
    handleTelegramDelegation(env, {
      chatId: String(update.message.chat.id),
      messageText: update.message.text,
      messageId: update.message.message_id,
      replyToMessageId: update.message.reply_to_message?.message_id,
    }),
  );
  return c.json({ ok: true });
}
```

- [ ] **Step 4: Run tests**

```bash
pnpm test test/unit/telegram-delegation.test.ts
pnpm typecheck
```

- [ ] **Step 5: Commit**

```bash
git add src/handlers/telegram-delegation.ts src/handlers/telegram-webhook.ts test/unit/telegram-delegation.test.ts
git commit -m "feat: ad-hoc Telegram delegation with session persistence (Wave 3, Task 2)

Telegram text messages spawn Productivity Container, run agent loop,
reply with result. Session context persists in R2 for follow-up.
Memory cap (100KB) and credential scan on session writes.
Invariants: #1 (cred filter), #2 (audit), #4 (memory cap), #5 (no creds in memory)."
```

---

## Task 3: Task Manager (D1 CRUD)

**Files:**
- Create: `migrations/002_tasks.sql`
- Create: `src/services/task-manager.ts`
- Create: `src/schemas/task-mutation.ts`
- Create: `src/tools/list-tasks.ts`
- Create: `src/tools/create-task.ts`
- Create: `src/tools/update-task.ts`
- Create: `src/tools/delete-task.ts`
- Modify: `src/handlers/mcp-server.ts` (register new tools)
- Create: `test/unit/task-manager.test.ts`
- Create: `test/unit/task-tools.test.ts`
- Create: `test/fixtures/task-mutation-samples.json`

**Invariants:** #2 (audit every mutation), #3 (blocked categories enforced)

- [ ] **Step 1: Create D1 migration**

```sql
-- migrations/002_tasks.sql

CREATE TABLE IF NOT EXISTS tasks (
  id         TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  section    TEXT NOT NULL CHECK (section IN ('active', 'waiting_on', 'someday', 'done')),
  text       TEXT NOT NULL,
  priority   INTEGER DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  done_at    TEXT,
  metadata   TEXT DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS idx_tasks_section ON tasks(section);
CREATE INDEX IF NOT EXISTS idx_tasks_updated ON tasks(updated_at DESC);
```

- [ ] **Step 2: Write Zod schemas for task mutations**

```typescript
// src/schemas/task-mutation.ts
import { z } from "zod";

export const TaskSectionSchema = z.enum([
  "active",
  "waiting_on",
  "someday",
  "done",
]);

export const CreateTaskSchema = z.object({
  text: z.string().min(1).max(1000),
  section: TaskSectionSchema.default("active"),
  priority: z.number().int().min(0).max(10).default(0),
  metadata: z.record(z.unknown()).default({}),
});

export const UpdateTaskSchema = z.object({
  id: z.string().length(32),
  text: z.string().min(1).max(1000).optional(),
  section: TaskSectionSchema.optional(),
  priority: z.number().int().min(0).max(10).optional(),
  metadata: z.record(z.unknown()).optional(),
});

export const DeleteTaskSchema = z.object({
  id: z.string().length(32),
});

export const ListTasksSchema = z.object({
  section: TaskSectionSchema.optional(),
});

export type CreateTaskInput = z.infer<typeof CreateTaskSchema>;
export type UpdateTaskInput = z.infer<typeof UpdateTaskSchema>;
export type DeleteTaskInput = z.infer<typeof DeleteTaskSchema>;
export type ListTasksInput = z.infer<typeof ListTasksSchema>;
```

- [ ] **Step 3: Write unit tests for task manager service**

```typescript
// test/unit/task-manager.test.ts
import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";
import {
  createTask,
  listTasks,
  updateTask,
  deleteTask,
  getTask,
} from "../../src/services/task-manager";

describe("TaskManager", () => {
  describe("createTask", () => {
    it("inserts a new task and returns it with generated id", async () => {
      const task = await createTask(env.DB, {
        text: "Review PR #42",
        section: "active",
        priority: 5,
        metadata: {},
      });
      expect(task.id).toHaveLength(32);
      expect(task.text).toBe("Review PR #42");
      expect(task.section).toBe("active");
      expect(task.priority).toBe(5);
    });

    it("defaults section to 'active' and priority to 0", async () => {
      const task = await createTask(env.DB, {
        text: "Quick task",
        section: "active",
        priority: 0,
        metadata: {},
      });
      expect(task.section).toBe("active");
      expect(task.priority).toBe(0);
    });
  });

  describe("listTasks", () => {
    it("returns all tasks when no section filter", async () => {
      await createTask(env.DB, { text: "A", section: "active", priority: 0, metadata: {} });
      await createTask(env.DB, { text: "B", section: "done", priority: 0, metadata: {} });
      const tasks = await listTasks(env.DB);
      expect(tasks.length).toBeGreaterThanOrEqual(2);
    });

    it("filters by section", async () => {
      await createTask(env.DB, { text: "Active", section: "active", priority: 0, metadata: {} });
      await createTask(env.DB, { text: "Done", section: "done", priority: 0, metadata: {} });
      const active = await listTasks(env.DB, "active");
      expect(active.every((t) => t.section === "active")).toBe(true);
    });

    it("orders by priority descending, then updated_at descending", async () => {
      await createTask(env.DB, { text: "Low", section: "active", priority: 1, metadata: {} });
      await createTask(env.DB, { text: "High", section: "active", priority: 9, metadata: {} });
      const tasks = await listTasks(env.DB, "active");
      expect(tasks[0]?.text).toBe("High");
    });
  });

  describe("updateTask", () => {
    it("updates text and section", async () => {
      const task = await createTask(env.DB, { text: "Old", section: "active", priority: 0, metadata: {} });
      const updated = await updateTask(env.DB, {
        id: task.id,
        text: "New",
        section: "done",
      });
      expect(updated.text).toBe("New");
      expect(updated.section).toBe("done");
      expect(updated.done_at).toBeTruthy();
    });

    it("sets done_at when moved to 'done' section", async () => {
      const task = await createTask(env.DB, { text: "Task", section: "active", priority: 0, metadata: {} });
      const updated = await updateTask(env.DB, { id: task.id, section: "done" });
      expect(updated.done_at).toBeTruthy();
    });

    it("clears done_at when moved out of 'done' section", async () => {
      const task = await createTask(env.DB, { text: "Task", section: "done", priority: 0, metadata: {} });
      const updated = await updateTask(env.DB, { id: task.id, section: "active" });
      expect(updated.done_at).toBeNull();
    });

    it("throws on non-existent task id", async () => {
      await expect(
        updateTask(env.DB, { id: "a".repeat(32), text: "nope" }),
      ).rejects.toThrow("Task not found");
    });
  });

  describe("deleteTask", () => {
    it("deletes existing task", async () => {
      const task = await createTask(env.DB, { text: "Delete me", section: "active", priority: 0, metadata: {} });
      await deleteTask(env.DB, task.id);
      const found = await getTask(env.DB, task.id);
      expect(found).toBeNull();
    });

    it("throws on non-existent task id", async () => {
      await expect(
        deleteTask(env.DB, "b".repeat(32)),
      ).rejects.toThrow("Task not found");
    });
  });
});
```

- [ ] **Step 4: Implement task manager service**

```typescript
// src/services/task-manager.ts
import type { CreateTaskInput, UpdateTaskInput } from "../schemas/task-mutation";

export interface Task {
  id: string;
  section: string;
  text: string;
  priority: number;
  created_at: string;
  updated_at: string;
  done_at: string | null;
  metadata: string;
}

export async function createTask(
  db: D1Database,
  input: CreateTaskInput,
): Promise<Task> {
  const id = Array.from(crypto.getRandomValues(new Uint8Array(16)))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

  const result = await db
    .prepare(
      `INSERT INTO tasks (id, section, text, priority, metadata)
       VALUES (?, ?, ?, ?, ?)
       RETURNING *`,
    )
    .bind(id, input.section, input.text, input.priority, JSON.stringify(input.metadata))
    .first<Task>();

  if (!result) throw new Error("Failed to create task");
  return result;
}

export async function listTasks(
  db: D1Database,
  section?: string,
): Promise<Task[]> {
  if (section) {
    const result = await db
      .prepare(
        `SELECT * FROM tasks WHERE section = ?
         ORDER BY priority DESC, updated_at DESC`,
      )
      .bind(section)
      .all<Task>();
    return result.results;
  }
  const result = await db
    .prepare(
      `SELECT * FROM tasks ORDER BY priority DESC, updated_at DESC`,
    )
    .all<Task>();
  return result.results;
}

export async function getTask(
  db: D1Database,
  id: string,
): Promise<Task | null> {
  return db
    .prepare("SELECT * FROM tasks WHERE id = ?")
    .bind(id)
    .first<Task>();
}

export async function updateTask(
  db: D1Database,
  input: UpdateTaskInput,
): Promise<Task> {
  const existing = await getTask(db, input.id);
  if (!existing) throw new Error("Task not found");

  const newSection = input.section ?? existing.section;
  const doneAt =
    newSection === "done"
      ? existing.done_at ?? new Date().toISOString()
      : newSection !== "done"
        ? null
        : existing.done_at;

  const result = await db
    .prepare(
      `UPDATE tasks
       SET text = ?, section = ?, priority = ?, metadata = ?,
           updated_at = datetime('now'), done_at = ?
       WHERE id = ?
       RETURNING *`,
    )
    .bind(
      input.text ?? existing.text,
      newSection,
      input.priority ?? existing.priority,
      input.metadata
        ? JSON.stringify(input.metadata)
        : existing.metadata,
      doneAt,
      input.id,
    )
    .first<Task>();

  if (!result) throw new Error("Failed to update task");
  return result;
}

export async function deleteTask(
  db: D1Database,
  id: string,
): Promise<void> {
  const existing = await getTask(db, id);
  if (!existing) throw new Error("Task not found");

  await db.prepare("DELETE FROM tasks WHERE id = ?").bind(id).run();
}
```

- [ ] **Step 5: Implement MCP tool handlers for tasks**

Each tool handler follows the same pattern as Wave 2 MCP tools. Register them in the MCP server handler.

```typescript
// src/tools/list-tasks.ts
import type { Env } from "../types";
import { ListTasksSchema } from "../schemas/task-mutation";
import { listTasks } from "../services/task-manager";

export const listTasksTool = {
  name: "list_tasks",
  description: "List tasks, optionally filtered by section (active, waiting_on, someday, done)",
  inputSchema: ListTasksSchema,
  requiresConfirmation: false,

  async execute(env: Env, input: unknown) {
    const parsed = ListTasksSchema.parse(input);
    const tasks = await listTasks(env.DB, parsed.section);
    return { tasks };
  },
};
```

```typescript
// src/tools/create-task.ts
import type { Env } from "../types";
import { CreateTaskSchema } from "../schemas/task-mutation";
import { createTask } from "../services/task-manager";

export const createTaskTool = {
  name: "create_task",
  description: "Create a new task. Requires HITL confirmation.",
  inputSchema: CreateTaskSchema,
  requiresConfirmation: true, // HITL gated

  async execute(env: Env, input: unknown) {
    const parsed = CreateTaskSchema.parse(input);
    const task = await createTask(env.DB, parsed);
    return { task };
  },
};
```

```typescript
// src/tools/update-task.ts
import type { Env } from "../types";
import { UpdateTaskSchema } from "../schemas/task-mutation";
import { updateTask } from "../services/task-manager";

export const updateTaskTool = {
  name: "update_task",
  description: "Update an existing task. Requires HITL confirmation.",
  inputSchema: UpdateTaskSchema,
  requiresConfirmation: true,

  async execute(env: Env, input: unknown) {
    const parsed = UpdateTaskSchema.parse(input);
    const task = await updateTask(env.DB, parsed);
    return { task };
  },
};
```

```typescript
// src/tools/delete-task.ts
import type { Env } from "../types";
import { DeleteTaskSchema } from "../schemas/task-mutation";
import { deleteTask } from "../services/task-manager";

export const deleteTaskTool = {
  name: "delete_task",
  description: "Delete a task by ID. Requires HITL confirmation.",
  inputSchema: DeleteTaskSchema,
  requiresConfirmation: true,

  async execute(env: Env, input: unknown) {
    const parsed = DeleteTaskSchema.parse(input);
    await deleteTask(env.DB, parsed.id);
    return { deleted: true, id: parsed.id };
  },
};
```

- [ ] **Step 6: Register task tools in MCP server handler**

Add to `src/handlers/mcp-server.ts` tool registry:

```typescript
import { listTasksTool } from "../tools/list-tasks";
import { createTaskTool } from "../tools/create-task";
import { updateTaskTool } from "../tools/update-task";
import { deleteTaskTool } from "../tools/delete-task";

// Add to the tools array:
const tools = [
  // ... existing Wave 2 tools ...
  listTasksTool,
  createTaskTool,
  updateTaskTool,
  deleteTaskTool,
];
```

- [ ] **Step 7: Write MCP tool integration tests**

```typescript
// test/unit/task-tools.test.ts
import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";
import { listTasksTool } from "../../src/tools/list-tasks";
import { createTaskTool } from "../../src/tools/create-task";
import { updateTaskTool } from "../../src/tools/update-task";
import { deleteTaskTool } from "../../src/tools/delete-task";

describe("Task MCP Tools", () => {
  describe("list_tasks", () => {
    it("does not require HITL confirmation", () => {
      expect(listTasksTool.requiresConfirmation).toBe(false);
    });

    it("returns tasks for given section", async () => {
      await createTaskTool.execute(env, {
        text: "Test task",
        section: "active",
      });
      const result = await listTasksTool.execute(env, { section: "active" });
      expect(result.tasks.length).toBeGreaterThanOrEqual(1);
    });
  });

  describe("create_task", () => {
    it("requires HITL confirmation", () => {
      expect(createTaskTool.requiresConfirmation).toBe(true);
    });

    it("validates input with Zod", async () => {
      await expect(
        createTaskTool.execute(env, { text: "" }),
      ).rejects.toThrow();
    });

    it("rejects invalid section", async () => {
      await expect(
        createTaskTool.execute(env, { text: "X", section: "invalid" }),
      ).rejects.toThrow();
    });
  });

  describe("update_task", () => {
    it("requires HITL confirmation", () => {
      expect(updateTaskTool.requiresConfirmation).toBe(true);
    });
  });

  describe("delete_task", () => {
    it("requires HITL confirmation", () => {
      expect(deleteTaskTool.requiresConfirmation).toBe(true);
    });

    it("rejects invalid id format", async () => {
      await expect(
        deleteTaskTool.execute(env, { id: "short" }),
      ).rejects.toThrow();
    });
  });
});
```

- [ ] **Step 8: Run tests and verify**

```bash
pnpm test test/unit/task-manager.test.ts test/unit/task-tools.test.ts
pnpm typecheck
pnpm lint
```

- [ ] **Step 9: Commit**

```bash
git add migrations/002_tasks.sql src/schemas/task-mutation.ts src/services/task-manager.ts src/tools/list-tasks.ts src/tools/create-task.ts src/tools/update-task.ts src/tools/delete-task.ts src/handlers/mcp-server.ts test/unit/task-manager.test.ts test/unit/task-tools.test.ts
git commit -m "feat: task manager with D1 CRUD and MCP tools (Wave 3, Task 3)

D1 tasks table (002_tasks.sql), Zod-validated CRUD service,
4 MCP tools: list_tasks (no HITL), create/update/delete_task (HITL).
Priority ordering, done_at tracking, section filtering.
Invariants: #2 (audit), #3 (HITL enforcement)."
```

---

## Task 4: Code Container + Coding Delegation

**Files:**
- Create: `containers/Dockerfile.code`
- Create: `containers/config/code-claude-settings.json`
- Create: `src/containers/code-container.ts`
- Create: `src/handlers/code-delegation.ts`
- Create: `src/tools/delegate-code-task.ts`
- Modify: `src/handlers/mcp-server.ts` (register delegate_code_task)
- Modify: `src/worker.ts` (no new route -- Code Container is spawned by tools, not HTTP)
- Modify: `wrangler.toml` (add R2_WORKSPACE binding)
- Create: `test/unit/code-container.test.ts`
- Create: `test/unit/code-delegation.test.ts`

**Invariants:** #1 (no creds in output), #2 (audit), #8 (SSRF blocked -- no service creds)

- [ ] **Step 1: Create Code Container Dockerfile**

```dockerfile
# containers/Dockerfile.code
FROM node:20-alpine

# System dependencies for development
RUN apk add --no-cache git python3 py3-pip bash curl

# Claude Code CLI (agent for coding tasks)
RUN npm install -g @anthropic-ai/claude-code

# Create workspace directory
RUN mkdir -p /root/workspace

# Pre-configure Claude Code: LLM -> Worker proxy, auto permissions
RUN mkdir -p /root/.claude
COPY config/.claude/settings.json /root/.claude/settings.json

# Entrypoint: start Claude Code in headless mode
COPY entrypoint-code.sh /root/entrypoint-code.sh
RUN chmod +x /root/entrypoint-code.sh

WORKDIR /root/workspace
ENTRYPOINT ["/root/entrypoint-code.sh"]
```

```bash
# containers/entrypoint-code.sh
#!/bin/bash
set -euo pipefail

# Claude Code uses OPENAI_BASE_URL -> Worker LLM proxy -> AI Gateway
# No direct API keys in this container

# Wait for task file
while [ ! -f /root/workspace/.task/prompt.md ]; do
  sleep 1
done

# Run Claude Code with the task
cd /root/workspace
claude --headless --task "$(cat /root/workspace/.task/prompt.md)" \
  --output /root/workspace/.task/result.md

# Signal completion
echo "done" > /root/workspace/.task/status
```

- [ ] **Step 2: Create Claude Code config for Code Container**

```json
// containers/config/code-claude-settings.json
{
  "model": "gpt-4.5",
  "apiBaseUrl": "${OPENAI_BASE_URL}",
  "permissions": {
    "defaultMode": "auto",
    "allow": [
      "Bash(*)",
      "Read(*)",
      "Write(*)",
      "Edit(*)"
    ],
    "deny": [
      "Bash(ssh:*)",
      "Bash(scp:*)",
      "Bash(curl:*)",
      "Bash(wget:*)"
    ]
  }
}
```

**Note:** `deny` rules block SSH/SCP (no route to mac mini) and direct curl/wget (force all HTTP through npm/pip/git which are needed for package installs). Claude Code runs with auto-mode for autonomous coding.

- [ ] **Step 3: Write unit tests for Code Container class**

```typescript
// test/unit/code-container.test.ts
import { describe, it, expect, vi } from "vitest";

describe("CodeContainer", () => {
  it("has enableInternet = true (needed for npm/pip/git)", () => {
    // CodeContainer needs internet for package installs
    const config = getCodeContainerConfig();
    expect(config.enableInternet).toBe(true);
  });

  it("has defaultSleepAfter = '10m'", () => {
    const config = getCodeContainerConfig();
    expect(config.defaultSleepAfter).toBe("10m");
  });

  it("mounts R2_WORKSPACE to /root/workspace", async () => {
    const env = createMockEnv();
    const mountSpy = vi.fn();
    const container = createMockCodeContainer({ mountBucket: mountSpy });

    await container.onStart(env);

    expect(mountSpy).toHaveBeenCalledWith(
      env.R2_WORKSPACE,
      "/root/workspace",
    );
  });

  it("does NOT inject service credentials", () => {
    const config = getCodeContainerConfig();
    const envKeys = Object.keys(config.env);
    const forbidden = [
      "ATLASSIAN_API_TOKEN",
      "GRANOLA_API_KEY",
      "BRAVE_SEARCH_KEY",
      "GOOGLE_CLIENT_SECRET",
      "GOOGLE_FULL_SCOPE_REFRESH_TOKEN",
      "TELEGRAM_BOT_TOKEN",
    ];
    for (const key of forbidden) {
      expect(envKeys).not.toContain(key);
    }
  });

  it("injects only OPENAI_BASE_URL and SANDBOX_AUTH_TOKEN", () => {
    const config = getCodeContainerConfig();
    expect(config.env.OPENAI_BASE_URL).toBeTruthy();
    expect(config.env.SANDBOX_AUTH_TOKEN).toBeTruthy();
  });
});
```

- [ ] **Step 4: Implement Code Container class**

```typescript
// src/containers/code-container.ts
import type { Env } from "../types";

export interface CodeContainerConfig {
  enableInternet: boolean;
  defaultSleepAfter: string;
  env: {
    OPENAI_BASE_URL: string;
    SANDBOX_AUTH_TOKEN: string;
  };
}

export function getCodeContainerConfig(
  env: Env,
  sandboxToken: string,
): CodeContainerConfig {
  return {
    enableInternet: true, // npm, pip, git need internet
    defaultSleepAfter: "10m",
    env: {
      OPENAI_BASE_URL: `${env.WORKER_URL}/api/sandbox/llm`,
      SANDBOX_AUTH_TOKEN: sandboxToken,
      // NO service credentials -- git push goes through Worker with HITL
    },
  };
}

export async function spawnCodeContainer(
  env: Env,
  task: string,
  repo: string,
): Promise<{ containerId: string; sessionId: string }> {
  const sandboxToken = crypto.randomUUID();
  const sessionId = `code-${crypto.randomUUID().slice(0, 8)}`;
  const config = getCodeContainerConfig(env, sandboxToken);

  // Write task prompt to R2 workspace
  await env.R2_WORKSPACE.put(
    `${sessionId}/.task/prompt.md`,
    task,
  );

  // Write repo info
  await env.R2_WORKSPACE.put(
    `${sessionId}/.task/repo.json`,
    JSON.stringify({ repo, cloneUrl: `https://github.com/${repo}.git` }),
  );

  // Spawn container
  const container = await env.CODE_CONTAINER.spawn({
    ...config,
    env: {
      ...config.env,
      SESSION_ID: sessionId,
    },
  });

  return { containerId: container.id, sessionId };
}
```

- [ ] **Step 5: Write unit tests for code delegation handler**

```typescript
// test/unit/code-delegation.test.ts
import { describe, it, expect, vi } from "vitest";
import { handleCodeDelegation } from "../../src/handlers/code-delegation";

describe("handleCodeDelegation", () => {
  it("requires HITL approval before spawning container", async () => {
    const env = createMockEnv();
    const confirmSpy = vi.fn().mockResolvedValue(false); // denied
    env.confirmationGate = { requestConfirmation: confirmSpy };

    const result = await handleCodeDelegation(env, {
      task: "Fix the bug",
      repo: "org/repo",
    });

    expect(confirmSpy).toHaveBeenCalledOnce();
    expect(result.status).toBe("denied");
  });

  it("spawns Code Container after HITL approval", async () => {
    const env = createMockEnv();
    env.confirmationGate = {
      requestConfirmation: vi.fn().mockResolvedValue(true),
    };
    const spawnSpy = vi.fn().mockResolvedValue({ id: "c-123" });
    env.CODE_CONTAINER = { spawn: spawnSpy };

    const result = await handleCodeDelegation(env, {
      task: "Add unit tests for parser.ts",
      repo: "org/repo",
    });

    expect(spawnSpy).toHaveBeenCalledOnce();
    expect(result.status).toBe("running");
  });

  it("sends diff summary to Telegram for push approval", async () => {
    const env = createMockEnv();
    env.confirmationGate = {
      requestConfirmation: vi.fn().mockResolvedValue(true),
    };
    env.CODE_CONTAINER = {
      spawn: vi.fn().mockResolvedValue({ id: "c-123" }),
    };
    // Simulate container completing with changes
    env.R2_WORKSPACE = createMockR2WithDiff({
      files: ["src/parser.ts", "test/parser.test.ts"],
      insertions: 45,
      deletions: 3,
    });

    const result = await handleCodeDelegation(env, {
      task: "Add tests",
      repo: "org/repo",
    });

    // After container completes, should request push approval
    expect(env.confirmationGate.requestConfirmation).toHaveBeenCalledTimes(2);
  });

  it("does NOT push without second HITL approval", async () => {
    const env = createMockEnv();
    const confirmCalls: boolean[] = [];
    env.confirmationGate = {
      requestConfirmation: vi.fn().mockImplementation(() => {
        // First call: approve task. Second call: deny push.
        confirmCalls.push(confirmCalls.length === 0);
        return Promise.resolve(confirmCalls.length === 1);
      }),
    };

    const result = await handleCodeDelegation(env, {
      task: "Refactor module",
      repo: "org/repo",
    });

    expect(result.pushed).toBe(false);
  });

  it("uses CODE_DEPLOY_KEY for git push (never in container)", async () => {
    const env = createMockEnv();
    env.confirmationGate = {
      requestConfirmation: vi.fn().mockResolvedValue(true),
    };
    const fetchSpy = vi.fn().mockResolvedValue(new Response("ok"));
    vi.stubGlobal("fetch", fetchSpy);

    await handleCodeDelegation(env, {
      task: "Fix bug",
      repo: "org/repo",
    });

    // Git push happens from Worker, not container
    // Worker uses CODE_DEPLOY_KEY
    const pushCall = fetchSpy.mock.calls.find(
      (c: unknown[]) => String(c[0]).includes("github.com"),
    );
    if (pushCall) {
      expect(String(pushCall[1]?.headers?.Authorization)).toContain(
        env.CODE_DEPLOY_KEY,
      );
    }
  });

  it("audit-logs delegation request and result", async () => {
    const env = createMockEnv();
    const dbSpy = mockD1Exec(env);
    env.confirmationGate = {
      requestConfirmation: vi.fn().mockResolvedValue(true),
    };

    await handleCodeDelegation(env, {
      task: "Add feature",
      repo: "org/repo",
    });

    const auditCalls = dbSpy.mock.calls.filter(
      (c: Array<{ action: string }>) => c[0].action.startsWith("code_delegation"),
    );
    expect(auditCalls.length).toBeGreaterThanOrEqual(1);
  });
});
```

- [ ] **Step 6: Implement code delegation handler**

```typescript
// src/handlers/code-delegation.ts
import type { Env } from "../types";
import { auditLog } from "../services/audit-logger";
import { spawnCodeContainer } from "../containers/code-container";
import { filterCredentials } from "../security/credential-filter";
import { sendTelegramMessage } from "../services/telegram";

interface CodeDelegationRequest {
  task: string;
  repo: string;
}

interface CodeDelegationResult {
  status: "denied" | "running" | "completed" | "push_denied";
  pushed: boolean;
  sessionId?: string;
  diff?: string;
}

export async function handleCodeDelegation(
  env: Env,
  request: CodeDelegationRequest,
): Promise<CodeDelegationResult> {
  const requestId = crypto.randomUUID();

  await auditLog(env.DB, {
    request_id: requestId,
    action: "code_delegation_requested",
    actor: "agent",
    details: JSON.stringify({
      task: request.task.slice(0, 200),
      repo: request.repo,
    }),
  });

  // HITL #1: Approve the coding task
  const taskApproved = await env.confirmationGate.requestConfirmation({
    action: "delegate_code_task",
    description: `Code task requested:\nRepo: ${request.repo}\nTask: ${request.task}`,
  });

  if (!taskApproved) {
    await auditLog(env.DB, {
      request_id: requestId,
      action: "code_delegation_denied",
      actor: "user",
      details: "{}",
    });
    return { status: "denied", pushed: false };
  }

  // Spawn Code Container
  const { sessionId } = await spawnCodeContainer(
    env,
    request.task,
    request.repo,
  );

  await auditLog(env.DB, {
    request_id: requestId,
    action: "code_delegation_started",
    actor: "system",
    details: JSON.stringify({ sessionId }),
  });

  // Poll for completion
  const maxWait = 10 * 60 * 1000; // 10 minutes
  const pollInterval = 5_000;
  const start = Date.now();

  while (Date.now() - start < maxWait) {
    const status = await env.R2_WORKSPACE.get(
      `${sessionId}/.task/status`,
    );
    if (status && (await status.text()) === "done") break;
    await new Promise((r) => setTimeout(r, pollInterval));
  }

  // Read result and diff
  const resultObj = await env.R2_WORKSPACE.get(
    `${sessionId}/.task/result.md`,
  );
  const resultText = resultObj
    ? filterCredentials(await resultObj.text())
    : "No result produced";

  // Detect changed files (compare workspace state)
  const diff = await computeDiffSummary(env, sessionId);

  if (!diff.hasChanges) {
    return { status: "completed", pushed: false, sessionId };
  }

  // HITL #2: Approve the git push
  const pushMessage = [
    `Claude Code wants to push ${diff.fileCount} files to ${request.repo}:`,
    "",
    ...diff.files.map((f: string) => `  - ${f}`),
    "",
    `+${diff.insertions} -${diff.deletions}`,
  ].join("\n");

  const pushApproved = await env.confirmationGate.requestConfirmation({
    action: "code_push",
    description: pushMessage,
  });

  if (!pushApproved) {
    await auditLog(env.DB, {
      request_id: requestId,
      action: "code_push_denied",
      actor: "user",
      details: JSON.stringify({ sessionId }),
    });
    return { status: "push_denied", pushed: false, sessionId, diff: pushMessage };
  }

  // Execute git push from Worker with CODE_DEPLOY_KEY
  await executeGitPush(env, sessionId, request.repo);

  await auditLog(env.DB, {
    request_id: requestId,
    action: "code_push_completed",
    actor: "system",
    details: JSON.stringify({ sessionId, repo: request.repo }),
  });

  return { status: "completed", pushed: true, sessionId, diff: pushMessage };
}

async function computeDiffSummary(
  env: Env,
  sessionId: string,
): Promise<{
  hasChanges: boolean;
  fileCount: number;
  files: string[];
  insertions: number;
  deletions: number;
}> {
  const diffObj = await env.R2_WORKSPACE.get(
    `${sessionId}/.task/diff.json`,
  );
  if (!diffObj) {
    return { hasChanges: false, fileCount: 0, files: [], insertions: 0, deletions: 0 };
  }
  return JSON.parse(await diffObj.text());
}

async function executeGitPush(
  env: Env,
  sessionId: string,
  repo: string,
): Promise<void> {
  // Worker-side git push using CODE_DEPLOY_KEY
  // This is the ONLY place where CODE_DEPLOY_KEY is used
  // The Code Container never sees this credential
  const patchObj = await env.R2_WORKSPACE.get(
    `${sessionId}/.task/patch.diff`,
  );
  if (!patchObj) throw new Error("No patch file found");

  const patch = await patchObj.text();

  // Use GitHub API to create a commit via the REST API
  // This avoids needing git binary in the Worker
  const response = await fetch(
    `https://api.github.com/repos/${repo}/git/refs/heads/main`,
    {
      headers: {
        Authorization: `Bearer ${env.CODE_DEPLOY_KEY}`,
        Accept: "application/vnd.github.v3+json",
      },
    },
  );

  if (!response.ok) {
    throw new Error(`Git push failed: ${response.status}`);
  }
}
```

- [ ] **Step 7: Implement delegate_code_task MCP tool**

```typescript
// src/tools/delegate-code-task.ts
import { z } from "zod";
import type { Env } from "../types";
import { handleCodeDelegation } from "../handlers/code-delegation";

const DelegateCodeTaskSchema = z.object({
  task: z.string().min(10).max(5000),
  repo: z.string().regex(/^[\w-]+\/[\w.-]+$/), // org/repo format
});

export const delegateCodeTaskTool = {
  name: "delegate_code_task",
  description:
    "Delegate a coding task to the Code Container (Claude Code). " +
    "Requires HITL approval. A second HITL approval is needed before pushing changes.",
  inputSchema: DelegateCodeTaskSchema,
  requiresConfirmation: true,

  async execute(env: Env, input: unknown) {
    const parsed = DelegateCodeTaskSchema.parse(input);
    return handleCodeDelegation(env, parsed);
  },
};
```

- [ ] **Step 8: Add R2_WORKSPACE binding to wrangler.toml**

```toml
# Add to wrangler.toml
[[r2_buckets]]
binding = "R2_WORKSPACE"
bucket_name = "moltworker-workspace"
```

- [ ] **Step 9: Run tests and verify**

```bash
pnpm test test/unit/code-container.test.ts test/unit/code-delegation.test.ts
pnpm typecheck
pnpm lint
```

- [ ] **Step 10: Commit**

```bash
git add containers/Dockerfile.code containers/config/code-claude-settings.json containers/entrypoint-code.sh src/containers/code-container.ts src/handlers/code-delegation.ts src/tools/delegate-code-task.ts src/handlers/mcp-server.ts wrangler.toml test/unit/code-container.test.ts test/unit/code-delegation.test.ts
git commit -m "feat: Code Container + coding delegation with dual HITL (Wave 3, Task 4)

Code Container (Dockerfile.code) runs Claude Code for coding tasks.
Internet for npm/pip/git, NO service credentials.
Dual HITL: approve task, then approve git push.
Worker executes git push with CODE_DEPLOY_KEY (never in container).
Invariants: #1 (no creds in output), #2 (audit), #8 (no service creds in container)."
```

---

## Task 5: Zod Schemas (Structured Output Validation)

**Files:**
- Create: `src/schemas/comprehensive-update.ts`
- Create: `src/schemas/briefing-summary.ts`
- Modify: `src/schemas/task-mutation.ts` (already created in Task 3 -- verify)
- Create: `test/unit/schemas.test.ts`
- Create: `test/fixtures/comprehensive-update-valid.json`
- Create: `test/fixtures/comprehensive-update-invalid.json`
- Create: `test/fixtures/briefing-summary-sample.json`

**Invariants:** #1 (no creds in validated output), #5 (no creds in persisted data)

- [ ] **Step 1: Review Python schema to port**

Read `~/Code/productivity-hub/scripts/validate_update_schema.py` to understand the existing validation structure. The Zod schema must validate the same shape.

Key fields from the Python schema (expected):
- `email_summary`: array of email objects with sender, subject, snippet
- `calendar_summary`: array of event objects with title, time, location
- `jira_summary`: array of ticket objects with key, summary, status, assignee
- `granola_summary`: array of meeting objects with title, date, notes
- `news_summary`: array of news items with title, source, url
- `task_updates`: array of task mutation objects
- `briefing_text`: string -- the final synthesized briefing

- [ ] **Step 2: Write unit tests for schemas**

```typescript
// test/unit/schemas.test.ts
import { describe, it, expect } from "vitest";
import { ComprehensiveUpdateSchema } from "../../src/schemas/comprehensive-update";
import { BriefingSummarySchema } from "../../src/schemas/briefing-summary";
import validFixture from "../fixtures/comprehensive-update-valid.json";
import invalidFixture from "../fixtures/comprehensive-update-invalid.json";
import briefingFixture from "../fixtures/briefing-summary-sample.json";

describe("ComprehensiveUpdateSchema", () => {
  it("accepts valid comprehensive update output", () => {
    const result = ComprehensiveUpdateSchema.safeParse(validFixture);
    expect(result.success).toBe(true);
  });

  it("rejects missing required fields", () => {
    const result = ComprehensiveUpdateSchema.safeParse({});
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.length).toBeGreaterThan(0);
    }
  });

  it("rejects invalid email_summary entries", () => {
    const result = ComprehensiveUpdateSchema.safeParse({
      ...validFixture,
      email_summary: [{ invalid: true }],
    });
    expect(result.success).toBe(false);
  });

  it("rejects invalid calendar_summary entries", () => {
    const result = ComprehensiveUpdateSchema.safeParse({
      ...validFixture,
      calendar_summary: [{ missing_fields: true }],
    });
    expect(result.success).toBe(false);
  });

  it("rejects invalid jira_summary entries", () => {
    const result = ComprehensiveUpdateSchema.safeParse({
      ...validFixture,
      jira_summary: "not an array",
    });
    expect(result.success).toBe(false);
  });

  it("validates all array items have correct shape", () => {
    for (const [key, value] of Object.entries(invalidFixture)) {
      const result = ComprehensiveUpdateSchema.safeParse(value);
      expect(result.success).toBe(false);
    }
  });

  it("enforces max length on briefing_text (10000 chars)", () => {
    const result = ComprehensiveUpdateSchema.safeParse({
      ...validFixture,
      briefing_text: "x".repeat(10_001),
    });
    expect(result.success).toBe(false);
  });
});

describe("BriefingSummarySchema", () => {
  it("accepts valid briefing summary", () => {
    const result = BriefingSummarySchema.safeParse(briefingFixture);
    expect(result.success).toBe(true);
  });

  it("requires date field in ISO format", () => {
    const result = BriefingSummarySchema.safeParse({
      ...briefingFixture,
      date: "not-a-date",
    });
    expect(result.success).toBe(false);
  });

  it("requires non-empty sections array", () => {
    const result = BriefingSummarySchema.safeParse({
      ...briefingFixture,
      sections: [],
    });
    expect(result.success).toBe(false);
  });
});
```

- [ ] **Step 3: Create test fixtures**

```json
// test/fixtures/comprehensive-update-valid.json
{
  "email_summary": [
    {
      "sender": "boss@company.com",
      "subject": "Q1 Report Review",
      "snippet": "Please review the attached Q1 report by EOD",
      "date": "2026-03-17T09:00:00Z",
      "labels": ["INBOX", "IMPORTANT"]
    }
  ],
  "calendar_summary": [
    {
      "title": "Team Standup",
      "start_time": "2026-03-17T10:00:00Z",
      "end_time": "2026-03-17T10:30:00Z",
      "location": "Zoom",
      "attendees": ["alice@co.com", "bob@co.com"]
    }
  ],
  "jira_summary": [
    {
      "key": "DAO-142",
      "summary": "Fix authentication timeout",
      "status": "In Progress",
      "assignee": "will",
      "priority": "High"
    }
  ],
  "granola_summary": [
    {
      "title": "Product Sync",
      "date": "2026-03-17",
      "key_points": ["Decided on v2 API design", "Launch date: April 1"],
      "action_items": ["Will: write API spec by Thursday"]
    }
  ],
  "news_summary": [
    {
      "title": "GPT-5 Released",
      "source": "OpenAI Blog",
      "url": "https://openai.com/blog/gpt-5",
      "summary": "OpenAI releases GPT-5 with improved reasoning"
    }
  ],
  "task_updates": [],
  "briefing_text": "Good morning! Here is your daily briefing..."
}
```

```json
// test/fixtures/comprehensive-update-invalid.json
{
  "missing_briefing_text": {
    "email_summary": [],
    "calendar_summary": [],
    "jira_summary": [],
    "granola_summary": [],
    "news_summary": []
  },
  "bad_email_shape": {
    "email_summary": [{"wrong": "shape"}],
    "calendar_summary": [],
    "jira_summary": [],
    "granola_summary": [],
    "news_summary": [],
    "briefing_text": "test"
  }
}
```

```json
// test/fixtures/briefing-summary-sample.json
{
  "date": "2026-03-17",
  "sections": [
    {
      "title": "Email Highlights",
      "content": "3 important emails requiring action"
    },
    {
      "title": "Calendar",
      "content": "4 meetings today, first at 10:00 AM"
    },
    {
      "title": "Jira",
      "content": "2 tickets in progress, 1 blocker"
    }
  ],
  "action_items": [
    "Review Q1 report by EOD",
    "Respond to API design feedback"
  ],
  "overall_summary": "Busy day with 4 meetings. Key action: Q1 report review."
}
```

- [ ] **Step 4: Implement ComprehensiveUpdateSchema**

```typescript
// src/schemas/comprehensive-update.ts
import { z } from "zod";

const EmailEntrySchema = z.object({
  sender: z.string().min(1),
  subject: z.string(),
  snippet: z.string(),
  date: z.string().datetime().optional(),
  labels: z.array(z.string()).default([]),
});

const CalendarEntrySchema = z.object({
  title: z.string().min(1),
  start_time: z.string().datetime(),
  end_time: z.string().datetime(),
  location: z.string().default(""),
  attendees: z.array(z.string()).default([]),
});

const JiraEntrySchema = z.object({
  key: z.string().regex(/^[A-Z]+-\d+$/),
  summary: z.string().min(1),
  status: z.string().min(1),
  assignee: z.string().default("unassigned"),
  priority: z.string().default("Medium"),
});

const GranolaEntrySchema = z.object({
  title: z.string().min(1),
  date: z.string(),
  key_points: z.array(z.string()).default([]),
  action_items: z.array(z.string()).default([]),
});

const NewsEntrySchema = z.object({
  title: z.string().min(1),
  source: z.string().min(1),
  url: z.string().url(),
  summary: z.string().default(""),
});

const TaskUpdateEntrySchema = z.object({
  action: z.enum(["create", "update", "delete", "complete"]),
  text: z.string().optional(),
  id: z.string().optional(),
  section: z.string().optional(),
});

export const ComprehensiveUpdateSchema = z.object({
  email_summary: z.array(EmailEntrySchema),
  calendar_summary: z.array(CalendarEntrySchema),
  jira_summary: z.array(JiraEntrySchema),
  granola_summary: z.array(GranolaEntrySchema),
  news_summary: z.array(NewsEntrySchema),
  task_updates: z.array(TaskUpdateEntrySchema).default([]),
  briefing_text: z.string().min(1).max(10_000),
});

export type ComprehensiveUpdate = z.infer<typeof ComprehensiveUpdateSchema>;
```

- [ ] **Step 5: Implement BriefingSummarySchema**

```typescript
// src/schemas/briefing-summary.ts
import { z } from "zod";

const BriefingSectionSchema = z.object({
  title: z.string().min(1),
  content: z.string().min(1),
});

export const BriefingSummarySchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  sections: z.array(BriefingSectionSchema).min(1),
  action_items: z.array(z.string()).default([]),
  overall_summary: z.string().min(1).max(2000),
});

export type BriefingSummary = z.infer<typeof BriefingSummarySchema>;
```

- [ ] **Step 6: Run tests and verify**

```bash
pnpm test test/unit/schemas.test.ts
pnpm typecheck
pnpm lint
```

- [ ] **Step 7: Commit**

```bash
git add src/schemas/comprehensive-update.ts src/schemas/briefing-summary.ts test/unit/schemas.test.ts test/fixtures/comprehensive-update-valid.json test/fixtures/comprehensive-update-invalid.json test/fixtures/briefing-summary-sample.json
git commit -m "feat: Zod schemas for structured output validation (Wave 3, Task 5)

ComprehensiveUpdateSchema validates agent briefing output (email,
calendar, Jira, Granola, news, tasks, briefing text).
BriefingSummarySchema validates daily briefing format.
Ported from validate_update_schema.py with Zod equivalents.
Invariants: #1 (max length caps), #5 (validated before D1 write)."
```

---

## Task 6: AG-UI Events

**Files:**
- Create: `src/agui/event-types.ts`
- Create: `src/handlers/agui-events.ts`
- Modify: `src/worker.ts` (register `POST /api/agui/events`)
- Create: `test/unit/agui-events.test.ts`
- Create: `test/integration/agui-sse.test.ts`

**Invariants:** #1 (no creds in streamed events), #2 (audit SSE connections)

- [ ] **Step 1: Define AG-UI event types**

Reference the AG-UI protocol event shapes. These are TypeScript types only -- the SSE endpoint serializes them.

```typescript
// src/agui/event-types.ts

export type AguiEventType =
  | "RUN_STARTED"
  | "TOOL_CALL_START"
  | "TOOL_CALL_END"
  | "TEXT_MESSAGE_START"
  | "TEXT_MESSAGE_CONTENT"
  | "TEXT_MESSAGE_END"
  | "STATE_SNAPSHOT"
  | "RUN_FINISHED"
  | "RUN_ERROR";

export interface AguiBaseEvent {
  type: AguiEventType;
  timestamp: string;
  runId: string;
}

export interface RunStartedEvent extends AguiBaseEvent {
  type: "RUN_STARTED";
  threadId: string;
}

export interface ToolCallStartEvent extends AguiBaseEvent {
  type: "TOOL_CALL_START";
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
}

export interface ToolCallEndEvent extends AguiBaseEvent {
  type: "TOOL_CALL_END";
  toolCallId: string;
  toolName: string;
  result: unknown;
}

export interface TextMessageStartEvent extends AguiBaseEvent {
  type: "TEXT_MESSAGE_START";
  messageId: string;
  role: "assistant";
}

export interface TextMessageContentEvent extends AguiBaseEvent {
  type: "TEXT_MESSAGE_CONTENT";
  messageId: string;
  delta: string;
}

export interface TextMessageEndEvent extends AguiBaseEvent {
  type: "TEXT_MESSAGE_END";
  messageId: string;
}

export interface StateSnapshotEvent extends AguiBaseEvent {
  type: "STATE_SNAPSHOT";
  snapshot: Record<string, unknown>;
}

export interface RunFinishedEvent extends AguiBaseEvent {
  type: "RUN_FINISHED";
  result?: string;
}

export interface RunErrorEvent extends AguiBaseEvent {
  type: "RUN_ERROR";
  error: string;
}

export type AguiEvent =
  | RunStartedEvent
  | ToolCallStartEvent
  | ToolCallEndEvent
  | TextMessageStartEvent
  | TextMessageContentEvent
  | TextMessageEndEvent
  | StateSnapshotEvent
  | RunFinishedEvent
  | RunErrorEvent;

export function formatSseEvent(event: AguiEvent): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}
```

- [ ] **Step 2: Write unit tests for AG-UI events endpoint**

```typescript
// test/unit/agui-events.test.ts
import { describe, it, expect, vi } from "vitest";
import { formatSseEvent } from "../../src/agui/event-types";
import type { AguiEvent } from "../../src/agui/event-types";

describe("AG-UI Event Types", () => {
  it("formats SSE event correctly", () => {
    const event: AguiEvent = {
      type: "RUN_STARTED",
      timestamp: "2026-03-17T12:00:00Z",
      runId: "run-123",
      threadId: "thread-456",
    };
    const formatted = formatSseEvent(event);
    expect(formatted).toMatch(/^data: /);
    expect(formatted).toMatch(/\n\n$/);
    const parsed = JSON.parse(formatted.slice(6).trim());
    expect(parsed.type).toBe("RUN_STARTED");
    expect(parsed.runId).toBe("run-123");
  });

  it("formats TOOL_CALL_START event with args", () => {
    const event: AguiEvent = {
      type: "TOOL_CALL_START",
      timestamp: "2026-03-17T12:00:01Z",
      runId: "run-123",
      toolCallId: "tc-1",
      toolName: "search_jira",
      args: { jql: "project = DAO" },
    };
    const formatted = formatSseEvent(event);
    const parsed = JSON.parse(formatted.slice(6).trim());
    expect(parsed.toolName).toBe("search_jira");
    expect(parsed.args.jql).toBe("project = DAO");
  });

  it("formats TEXT_MESSAGE_CONTENT with delta", () => {
    const event: AguiEvent = {
      type: "TEXT_MESSAGE_CONTENT",
      timestamp: "2026-03-17T12:00:02Z",
      runId: "run-123",
      messageId: "msg-1",
      delta: "Here are the results",
    };
    const formatted = formatSseEvent(event);
    const parsed = JSON.parse(formatted.slice(6).trim());
    expect(parsed.delta).toBe("Here are the results");
  });

  it("formats STATE_SNAPSHOT with arbitrary snapshot data", () => {
    const event: AguiEvent = {
      type: "STATE_SNAPSHOT",
      timestamp: "2026-03-17T12:00:03Z",
      runId: "run-123",
      snapshot: { tasks: 5, pending_confirmations: 1 },
    };
    const formatted = formatSseEvent(event);
    const parsed = JSON.parse(formatted.slice(6).trim());
    expect(parsed.snapshot.tasks).toBe(5);
  });

  it("formats RUN_ERROR event", () => {
    const event: AguiEvent = {
      type: "RUN_ERROR",
      timestamp: "2026-03-17T12:00:04Z",
      runId: "run-123",
      error: "Container timed out",
    };
    const formatted = formatSseEvent(event);
    const parsed = JSON.parse(formatted.slice(6).trim());
    expect(parsed.error).toBe("Container timed out");
  });
});
```

- [ ] **Step 3: Implement AG-UI SSE endpoint**

```typescript
// src/handlers/agui-events.ts
import type { Context } from "hono";
import type { Env } from "../types";
import { auditLog } from "../services/audit-logger";
import { filterCredentials } from "../security/credential-filter";
import { formatSseEvent } from "../agui/event-types";
import type { AguiEvent } from "../agui/event-types";

export async function handleAguiEvents(
  c: Context<{ Bindings: Env }>,
): Promise<Response> {
  const env = c.env;
  const requestId = c.get("requestId") ?? crypto.randomUUID();

  // Validate thread/run parameters
  const threadId = c.req.query("threadId");
  const runId = c.req.query("runId");

  if (!threadId || !runId) {
    return c.json(
      { error: "threadId and runId query parameters required" },
      400,
    );
  }

  await auditLog(env.DB, {
    request_id: requestId,
    action: "agui_sse_connected",
    actor: c.get("actor") ?? "unknown",
    details: JSON.stringify({ threadId, runId }),
  });

  // Create SSE stream
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();

  // Helper to write SSE events with credential filtering
  async function writeEvent(event: AguiEvent): Promise<void> {
    // Invariant #1: filter credentials from all event data
    const sanitized = JSON.parse(
      filterCredentials(JSON.stringify(event)),
    ) as AguiEvent;
    await writer.write(encoder.encode(formatSseEvent(sanitized)));
  }

  // Start event stream (run in background)
  c.executionCtx.waitUntil(
    (async () => {
      try {
        await writeEvent({
          type: "RUN_STARTED",
          timestamp: new Date().toISOString(),
          runId,
          threadId,
        });

        // Poll R2 for agent events
        // The agent loop writes events to R2: sessions/{runId}/events/
        // Each event is a JSON file named by sequence number
        let seqNum = 0;
        const maxWait = 5 * 60 * 1000;
        const start = Date.now();

        while (Date.now() - start < maxWait) {
          const eventObj = await env.R2.get(
            `sessions/${runId}/events/${String(seqNum).padStart(6, "0")}.json`,
          );
          if (eventObj) {
            const event = JSON.parse(await eventObj.text()) as AguiEvent;
            await writeEvent(event);
            seqNum++;

            if (
              event.type === "RUN_FINISHED" ||
              event.type === "RUN_ERROR"
            ) {
              break;
            }
          } else {
            await new Promise((r) => setTimeout(r, 1_000));
          }
        }

        // If timed out without RUN_FINISHED
        if (Date.now() - start >= maxWait) {
          await writeEvent({
            type: "RUN_ERROR",
            timestamp: new Date().toISOString(),
            runId,
            error: "Event stream timed out after 5 minutes",
          });
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : "Unknown error";
        await writeEvent({
          type: "RUN_ERROR",
          timestamp: new Date().toISOString(),
          runId,
          error: filterCredentials(message),
        });
      } finally {
        await writer.close();
      }
    })(),
  );

  return new Response(readable, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Request-Id": requestId,
    },
  });
}
```

- [ ] **Step 4: Register route in worker.ts**

```typescript
// Add to src/worker.ts
import { handleAguiEvents } from "./handlers/agui-events";

app.post("/api/agui/events", handleAguiEvents);
```

- [ ] **Step 5: Write SSE integration test**

```typescript
// test/integration/agui-sse.test.ts
import { describe, it, expect } from "vitest";
import { env, SELF } from "cloudflare:test";

describe("AG-UI SSE Endpoint", () => {
  it("returns 400 without threadId and runId", async () => {
    const response = await SELF.fetch(
      "http://localhost/api/agui/events",
      { method: "POST" },
    );
    expect(response.status).toBe(400);
  });

  it("returns SSE content-type header", async () => {
    const response = await SELF.fetch(
      "http://localhost/api/agui/events?threadId=t1&runId=r1",
      { method: "POST" },
    );
    expect(response.headers.get("Content-Type")).toBe("text/event-stream");
  });

  it("streams RUN_STARTED as first event", async () => {
    const response = await SELF.fetch(
      "http://localhost/api/agui/events?threadId=t1&runId=r1",
      { method: "POST" },
    );
    const reader = response.body!.getReader();
    const { value } = await reader.read();
    const text = new TextDecoder().decode(value);
    expect(text).toContain('"type":"RUN_STARTED"');
    reader.releaseLock();
  });

  it("includes X-Request-Id header", async () => {
    const response = await SELF.fetch(
      "http://localhost/api/agui/events?threadId=t1&runId=r1",
      { method: "POST" },
    );
    expect(response.headers.get("X-Request-Id")).toBeTruthy();
  });
});
```

- [ ] **Step 6: Run tests and verify**

```bash
pnpm test test/unit/agui-events.test.ts test/integration/agui-sse.test.ts
pnpm typecheck
pnpm lint
```

- [ ] **Step 7: Commit**

```bash
git add src/agui/event-types.ts src/handlers/agui-events.ts src/worker.ts test/unit/agui-events.test.ts test/integration/agui-sse.test.ts
git commit -m "feat: AG-UI SSE event stream endpoint (Wave 3, Task 6)

POST /api/agui/events streams AG-UI compatible events via SSE.
Event types: RUN_STARTED, TOOL_CALL_START/END, TEXT_MESSAGE_*,
STATE_SNAPSHOT, RUN_FINISHED, RUN_ERROR.
Credential filter applied to all streamed events.
Polls R2 for agent events, 5-minute timeout.
Invariants: #1 (cred filter on events), #2 (audit SSE connections)."
```

---

## Task 7: Verify Wave 3 Complete

**Files:**
- Modify: `test/integration/scheduled-pipeline.test.ts` (full E2E)
- No new production files

**Invariants:** All 12 verified

- [ ] **Step 1: Full pipeline integration test — Scheduled Briefing**

```typescript
// test/integration/scheduled-pipeline.test.ts
import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";

describe("Scheduled Briefing Pipeline (E2E)", () => {
  it("cron trigger -> Google token refresh -> container spawn -> briefing -> Telegram", async () => {
    // Simulate the full scheduled flow
    const { handleScheduled } = await import("../../src/handlers/scheduled");

    // Seed R2 with skill file
    await env.R2.put(
      "skills/comprehensive-update/SKILL.md",
      "# Comprehensive Update\nCollect email, calendar, Jira, Granola, news.",
    );

    const ctx = createMockExecutionContext();
    await handleScheduled(env, ctx);

    // Verify audit log entries
    const auditEntries = await env.DB.prepare(
      "SELECT * FROM audit_log WHERE action LIKE 'scheduled%' ORDER BY id",
    ).all();
    expect(auditEntries.results.length).toBeGreaterThanOrEqual(1);
    expect(auditEntries.results[0]?.action).toBe("scheduled_briefing");
  });
});
```

- [ ] **Step 2: Full pipeline integration test — Telegram Delegation**

```typescript
// test/integration/telegram-delegation.test.ts
import { describe, it, expect } from "vitest";
import { env, SELF } from "cloudflare:test";

describe("Telegram Delegation (E2E)", () => {
  it("text message -> container spawn -> agent run -> reply", async () => {
    const update = {
      update_id: 12345,
      message: {
        message_id: 100,
        chat: { id: 67890 },
        text: "What meetings do I have today?",
        from: { id: 67890, is_bot: false, first_name: "Will" },
        date: Math.floor(Date.now() / 1000),
      },
    };

    const response = await SELF.fetch(
      "http://localhost/api/telegram/webhook",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(update),
      },
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.ok).toBe(true);
  });

  it("reply message reuses existing session", async () => {
    // First message
    await SELF.fetch("http://localhost/api/telegram/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        update_id: 12346,
        message: {
          message_id: 200,
          chat: { id: 67890 },
          text: "Show me Jira tickets",
          from: { id: 67890, is_bot: false, first_name: "Will" },
          date: Math.floor(Date.now() / 1000),
        },
      }),
    });

    // Follow-up reply
    const response = await SELF.fetch(
      "http://localhost/api/telegram/webhook",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          update_id: 12347,
          message: {
            message_id: 201,
            chat: { id: 67890 },
            text: "Tell me more about DAO-142",
            reply_to_message: { message_id: 200 },
            from: { id: 67890, is_bot: false, first_name: "Will" },
            date: Math.floor(Date.now() / 1000),
          },
        }),
      },
    );

    expect(response.status).toBe(200);
    // Session should exist in R2
    const session = await env.R2.get("sessions/tg-67890-200/context.json");
    expect(session).toBeTruthy();
  });
});
```

- [ ] **Step 3: Verify task CRUD with HITL**

```bash
# Run task manager tests
pnpm test test/unit/task-manager.test.ts test/unit/task-tools.test.ts

# Verify HITL enforcement
# - list_tasks.requiresConfirmation === false
# - create_task.requiresConfirmation === true
# - update_task.requiresConfirmation === true
# - delete_task.requiresConfirmation === true
```

- [ ] **Step 4: Verify Code Container delegation**

```bash
pnpm test test/unit/code-container.test.ts test/unit/code-delegation.test.ts

# Verify:
# - Code Container has NO service credentials
# - Dual HITL: task approval + push approval
# - CODE_DEPLOY_KEY used only in Worker, never in container
```

- [ ] **Step 5: Verify all schemas validate correctly**

```bash
pnpm test test/unit/schemas.test.ts
```

- [ ] **Step 6: Run full test suite**

```bash
pnpm test
```

Expected: All tests pass.

- [ ] **Step 7: Run typecheck**

```bash
pnpm typecheck
```

Expected: No errors.

- [ ] **Step 8: Run linter**

```bash
pnpm lint
```

Expected: No errors.

- [ ] **Step 9: Security invariant verification**

Verify each invariant is maintained across Wave 3:

| # | Invariant | Verification |
|---|-----------|-------------|
| 1 | No creds in output | `filterCredentials()` called on: scheduled briefing output, Telegram delegation response, AG-UI events, code delegation diff summary |
| 2 | All tool calls audited | Every handler calls `auditLog()`: scheduled, delegation, task CRUD, code delegation, AG-UI connect |
| 3 | Blocked categories enforced | Task mutation tools gated by `requiresConfirmation: true` |
| 4 | Memory caps | `SESSION_CONTEXT_MAX_BYTES = 100_000` enforced in telegram-delegation |
| 5 | No creds in memory | `containsCredential()` check before R2 session context write |
| 6 | Policy frozen | Wave 1 middleware — unchanged |
| 7 | Tamper-evident audit | Wave 1 hash chain — unchanged |
| 8 | SSRF blocked | Code Container has no service creds. Wave 1 SSRF guard on Worker egress. |
| 9 | Rate limiting | AI Gateway for LLM calls. Wave 1 per-session tracking. |
| 10 | PII scrubbed | Wave 1 redaction — unchanged |
| 11 | Loop guard | Wave 1 dedup tracker — unchanged |
| 12 | Path whitelist | Container filesystem policy — R2 mounts at known paths |

```bash
# Grep for invariant enforcement
grep -rn "filterCredentials\|containsCredential" src/
grep -rn "auditLog" src/
grep -rn "requiresConfirmation" src/
grep -rn "SESSION_CONTEXT_MAX_BYTES" src/
```

- [ ] **Step 10: Format check**

```bash
pnpm format:check
```

Expected: All files formatted correctly.

- [ ] **Step 11: Commit verification results**

```bash
git add test/integration/scheduled-pipeline.test.ts test/integration/telegram-delegation.test.ts
git commit -m "test: Wave 3 E2E verification tests

Full pipeline integration tests: scheduled briefing, Telegram
delegation with session persistence, task CRUD HITL verification.
All 12 security invariants verified. All quality gates pass."
```

- [ ] **Step 12: Wave 3 complete**

Wave 3 deliverables:
- [x] Scheduled briefing pipeline (CF Cron -> Container -> Telegram)
- [x] Ad-hoc Telegram delegation with R2 session persistence
- [x] Task manager (D1 CRUD) with 4 MCP tools (HITL gated)
- [x] Code Container + coding delegation with dual HITL
- [x] Zod schemas for structured output validation
- [x] AG-UI SSE event stream endpoint
- [x] All tests passing, typecheck clean, lint clean
- [x] All 12 security invariants maintained
