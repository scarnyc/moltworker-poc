import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { formatSseEvent } from "../../src/agui/event-types";
import type { AguiEvent } from "../../src/agui/event-types";
import { handleAguiEvents } from "../../src/handlers/agui-events";
import { sandboxAuth } from "../../src/security/sandbox-auth";
import type { Env } from "../../src/types";

// ---------------------------------------------------------------------------
// Test app factory — mirrors the worker.ts route setup
// ---------------------------------------------------------------------------

function makeDb() {
	return {
		prepare: vi.fn().mockReturnValue({
			bind: vi.fn().mockReturnValue({
				run: vi.fn().mockResolvedValue({ meta: { changes: 1 } }),
				first: vi.fn().mockResolvedValue(null),
			}),
			first: vi.fn().mockResolvedValue(null),
		}),
		batch: vi.fn().mockResolvedValue([{ meta: { changes: 1 } }]),
	};
}

function makeR2(overrides: Partial<{ get: ReturnType<typeof vi.fn> }> = {}) {
	return {
		get: vi.fn().mockResolvedValue(null),
		put: vi.fn().mockResolvedValue(undefined),
		...overrides,
	};
}

function createTestApp(envOverrides: Partial<Env> = {}) {
	const app = new Hono<{ Bindings: Env }>();
	app.post("/api/agui/events", sandboxAuth(), handleAguiEvents);
	return { app, env: makeTestEnv(envOverrides) };
}

function makeTestEnv(overrides: Partial<Env> = {}): Env {
	return {
		DB: makeDb() as unknown as D1Database,
		KV: {} as KVNamespace,
		R2: makeR2() as unknown as R2Bucket,
		R2_SKILLS: {} as R2Bucket,
		R2_SESSIONS: {} as R2Bucket,
		CONTAINERS: {},
		SANDBOX_AUTH_TOKEN: "test-sandbox-token",
		OPENAI_API_KEY: "sk-test",
		ATLASSIAN_API_TOKEN: "test-atlassian",
		ATLASSIAN_EMAIL: "test@example.com",
		ATLASSIAN_DOMAIN: "test.atlassian.net",
		GOOGLE_CLIENT_ID: "test-client-id",
		GOOGLE_CLIENT_SECRET: "test-client-secret",
		GOOGLE_FULL_SCOPE_REFRESH_TOKEN: "test-full-refresh",
		GOOGLE_REFRESH_TOKEN_READONLY: "test-readonly-refresh",
		GRANOLA_API_KEY: "test-granola-key",
		TELEGRAM_BOT_TOKEN: "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi",
		TELEGRAM_CHAT_ID: "12345",
		BRAVE_SEARCH_KEY: "test-brave-key",
		CODE_DEPLOY_KEY: "test-deploy-key",
		ENVIRONMENT: "development",
		AI_GATEWAY_URL: "https://gateway.ai.cloudflare.com/v1/account/gateway",
		...overrides,
	} as Env;
}

/** Fake ExecutionContext for Hono's c.executionCtx — captures waitUntil promises. */
function makeExecCtx() {
	return { waitUntil: vi.fn(), passThroughOnException: vi.fn() };
}

function makeAuthHeader(token = "test-sandbox-token") {
	return { Authorization: `Bearer ${token}` };
}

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

	it("formats TOOL_CALL_END with result", () => {
		const event: AguiEvent = {
			type: "TOOL_CALL_END",
			timestamp: "2026-03-17T12:00:05Z",
			runId: "run-123",
			toolCallId: "tc-1",
			toolName: "search_jira",
			result: { issues: [] },
		};
		const formatted = formatSseEvent(event);
		const parsed = JSON.parse(formatted.slice(6).trim());
		expect(parsed.type).toBe("TOOL_CALL_END");
		expect(parsed.toolCallId).toBe("tc-1");
	});

	it("formats TEXT_MESSAGE_START with role assistant", () => {
		const event: AguiEvent = {
			type: "TEXT_MESSAGE_START",
			timestamp: "2026-03-17T12:00:06Z",
			runId: "run-123",
			messageId: "msg-1",
			role: "assistant",
		};
		const formatted = formatSseEvent(event);
		const parsed = JSON.parse(formatted.slice(6).trim());
		expect(parsed.role).toBe("assistant");
	});

	it("formats TEXT_MESSAGE_END", () => {
		const event: AguiEvent = {
			type: "TEXT_MESSAGE_END",
			timestamp: "2026-03-17T12:00:07Z",
			runId: "run-123",
			messageId: "msg-1",
		};
		const formatted = formatSseEvent(event);
		const parsed = JSON.parse(formatted.slice(6).trim());
		expect(parsed.type).toBe("TEXT_MESSAGE_END");
		expect(parsed.messageId).toBe("msg-1");
	});

	it("formats RUN_FINISHED with optional result", () => {
		const event: AguiEvent = {
			type: "RUN_FINISHED",
			timestamp: "2026-03-17T12:00:08Z",
			runId: "run-123",
			result: "Task completed successfully",
		};
		const formatted = formatSseEvent(event);
		const parsed = JSON.parse(formatted.slice(6).trim());
		expect(parsed.result).toBe("Task completed successfully");
	});

	it("formats RUN_FINISHED without result field", () => {
		const event: AguiEvent = {
			type: "RUN_FINISHED",
			timestamp: "2026-03-17T12:00:09Z",
			runId: "run-123",
		};
		const formatted = formatSseEvent(event);
		const parsed = JSON.parse(formatted.slice(6).trim());
		expect(parsed.type).toBe("RUN_FINISHED");
		expect(parsed.result).toBeUndefined();
	});

	it("formats STATE_DELTA event with JSON Patch operations", () => {
		const event: AguiEvent = {
			type: "STATE_DELTA",
			timestamp: "2026-03-22T12:00:00Z",
			runId: "run-123",
			delta: [
				{
					op: "replace",
					path: "/confirmations/0/status",
					value: "approved",
				},
			],
		};
		const formatted = formatSseEvent(event);
		const parsed = JSON.parse(formatted.slice(6).trim());
		expect(parsed.type).toBe("STATE_DELTA");
		expect(parsed.delta[0].op).toBe("replace");
		expect(parsed.delta[0].path).toBe("/confirmations/0/status");
		expect(parsed.delta[0].value).toBe("approved");
	});

	it("formats STATE_DELTA with add and remove operations", () => {
		const event: AguiEvent = {
			type: "STATE_DELTA",
			timestamp: "2026-03-22T12:00:01Z",
			runId: "run-123",
			delta: [
				{ op: "add", path: "/confirmations/-", value: { id: "conf-abc" } },
				{ op: "remove", path: "/confirmations/0" },
			],
		};
		const formatted = formatSseEvent(event);
		const parsed = JSON.parse(formatted.slice(6).trim());
		expect(parsed.delta).toHaveLength(2);
		expect(parsed.delta[0].op).toBe("add");
		expect(parsed.delta[1].op).toBe("remove");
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
		expect(parsed.type).toBe("STEP_STARTED");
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
		expect(parsed.stepName).toBe("awaiting_confirmation");
	});

	it("STEP_STARTED and STEP_FINISHED serialize to valid SSE", () => {
		const started: AguiEvent = {
			type: "STEP_STARTED",
			timestamp: "2026-03-22T12:00:00Z",
			runId: "run-456",
			stepName: "tool_execution",
		};
		const finished: AguiEvent = {
			type: "STEP_FINISHED",
			timestamp: "2026-03-22T12:00:05Z",
			runId: "run-456",
			stepName: "tool_execution",
		};
		expect(formatSseEvent(started)).toMatch(/^data: /);
		expect(formatSseEvent(started)).toMatch(/\n\n$/);
		expect(formatSseEvent(finished)).toMatch(/^data: /);
		expect(formatSseEvent(finished)).toMatch(/\n\n$/);
	});

	it("SSE output always ends with double newline", () => {
		const event: AguiEvent = {
			type: "RUN_STARTED",
			timestamp: "2026-03-17T12:00:00Z",
			runId: "run-abc",
			threadId: "thread-xyz",
		};
		expect(formatSseEvent(event).endsWith("\n\n")).toBe(true);
	});

	it("SSE output is valid JSON after stripping the data: prefix", () => {
		const event: AguiEvent = {
			type: "STATE_SNAPSHOT",
			timestamp: "2026-03-17T12:00:00Z",
			runId: "run-abc",
			snapshot: { key: "value" },
		};
		const formatted = formatSseEvent(event);
		// Strip "data: " prefix and trailing \n\n
		const jsonStr = formatted.replace(/^data: /, "").trim();
		expect(() => JSON.parse(jsonStr)).not.toThrow();
	});
});

// ---------------------------------------------------------------------------
// Handler behavioral tests — POST /api/agui/events
// ---------------------------------------------------------------------------

describe("handleAguiEvents handler", () => {
	it("returns 400 when threadId is missing", async () => {
		const { app, env } = createTestApp();
		const execCtx = makeExecCtx();

		const res = await app.request(
			new Request("http://localhost/api/agui/events?runId=run-123", {
				method: "POST",
				headers: { ...makeAuthHeader() },
			}),
			undefined,
			env,
			execCtx,
		);

		expect(res.status).toBe(400);
		const body = (await res.json()) as { error: string };
		expect(body.error).toMatch(/threadId/i);
	});

	it("returns 400 when runId is missing", async () => {
		const { app, env } = createTestApp();
		const execCtx = makeExecCtx();

		const res = await app.request(
			new Request("http://localhost/api/agui/events?threadId=thread-456", {
				method: "POST",
				headers: { ...makeAuthHeader() },
			}),
			undefined,
			env,
			execCtx,
		);

		expect(res.status).toBe(400);
		const body = (await res.json()) as { error: string };
		expect(body.error).toMatch(/runId/i);
	});

	it("returns 400 when both threadId and runId are missing", async () => {
		const { app, env } = createTestApp();
		const execCtx = makeExecCtx();

		const res = await app.request(
			new Request("http://localhost/api/agui/events", {
				method: "POST",
				headers: { ...makeAuthHeader() },
			}),
			undefined,
			env,
			execCtx,
		);

		expect(res.status).toBe(400);
	});

	it("returns 200 with text/event-stream content-type for valid request", async () => {
		const { app, env } = createTestApp();
		const execCtx = makeExecCtx();

		const res = await app.request(
			new Request("http://localhost/api/agui/events?threadId=thread-456&runId=run-123", {
				method: "POST",
				headers: { ...makeAuthHeader() },
			}),
			undefined,
			env,
			execCtx,
		);

		expect(res.status).toBe(200);
		expect(res.headers.get("Content-Type")).toBe("text/event-stream");
	});

	it("includes Cache-Control: no-cache header on valid SSE response", async () => {
		const { app, env } = createTestApp();
		const execCtx = makeExecCtx();

		const res = await app.request(
			new Request("http://localhost/api/agui/events?threadId=thread-456&runId=run-123", {
				method: "POST",
				headers: { ...makeAuthHeader() },
			}),
			undefined,
			env,
			execCtx,
		);

		expect(res.headers.get("Cache-Control")).toBe("no-cache");
	});

	it("reflects X-Request-Id from client or generates one when absent", async () => {
		const { app, env } = createTestApp();
		const execCtx = makeExecCtx();

		const res = await app.request(
			new Request("http://localhost/api/agui/events?threadId=thread-456&runId=run-123", {
				method: "POST",
				headers: { ...makeAuthHeader(), "X-Request-Id": "client-req-id-999" },
			}),
			undefined,
			env,
			execCtx,
		);

		expect(res.headers.get("X-Request-Id")).toBe("client-req-id-999");
	});

	it("generates X-Request-Id when client does not supply one", async () => {
		const { app, env } = createTestApp();
		const execCtx = makeExecCtx();

		const res = await app.request(
			new Request("http://localhost/api/agui/events?threadId=thread-456&runId=run-123", {
				method: "POST",
				headers: { ...makeAuthHeader() },
			}),
			undefined,
			env,
			execCtx,
		);

		const requestId = res.headers.get("X-Request-Id");
		expect(requestId).toBeTruthy();
		// Should be a UUID-shaped string
		expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
	});

	it("returns 401 without a valid sandbox auth token", async () => {
		const { app, env } = createTestApp();
		const execCtx = makeExecCtx();

		const res = await app.request(
			new Request("http://localhost/api/agui/events?threadId=thread-456&runId=run-123", {
				method: "POST",
				// No Authorization header
			}),
			undefined,
			env,
			execCtx,
		);

		expect(res.status).toBe(401);
	});
});
