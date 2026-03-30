import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	type CallbackDeps,
	handleDelegationCallback,
} from "../../src/handlers/delegation-callback";

// ---------------------------------------------------------------------------
// Helpers — dependency injection (vi.mock doesn't work in vitest-pool-workers)
// ---------------------------------------------------------------------------

function createMockR2() {
	const store = new Map<string, string>();
	return {
		get: vi.fn(async (key: string) => {
			const value = store.get(key);
			if (!value) return null;
			return { text: async () => value };
		}),
		put: vi.fn(async (key: string, value: string) => {
			store.set(key, value);
		}),
		delete: vi.fn().mockResolvedValue(undefined),
		list: vi.fn().mockResolvedValue({ objects: [] }),
		_store: store,
	};
}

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

interface TestEnv {
	DB: D1Database;
	R2_SESSIONS: R2Bucket;
	TELEGRAM_BOT_TOKEN: string;
	TELEGRAM_CHAT_ID: string;
}

function createTestEnv(r2Override?: ReturnType<typeof createMockR2>): TestEnv {
	return {
		DB: makeDb() as unknown as D1Database,
		R2_SESSIONS: (r2Override ?? createMockR2()) as unknown as R2Bucket,
		TELEGRAM_BOT_TOKEN: "123456:ABC-DEF-test",
		TELEGRAM_CHAT_ID: "12345",
	};
}

function createMockDeps(): CallbackDeps {
	const sendMessage = vi.fn().mockResolvedValue({ content: '{"ok":true}' });
	return {
		sendMessage,
		sendChatAction: vi.fn().mockResolvedValue(undefined),
		splitAndSendFn: vi.fn().mockResolvedValue({ chunks: 1, results: [{ content: '{"ok":true}' }] }),
	};
}

const METADATA = {
	chatId: "12345",
	messageId: 100,
	requestId: "req-abc-123",
	source: "telegram",
	createdAt: "2026-03-23T21:00:00.000Z",
};

function makeApp(_env: TestEnv, deps: CallbackDeps) {
	const app = new Hono<{ Bindings: TestEnv }>();
	app.post("/callback", (c) => handleDelegationCallback(c as never, deps));
	return app;
}

async function postCallback(
	app: ReturnType<typeof makeApp>,
	env: TestEnv,
	body: unknown,
): Promise<Response> {
	return app.request(
		"/callback",
		{
			method: "POST",
			body: JSON.stringify(body),
			headers: { "Content-Type": "application/json" },
		},
		env,
	);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("handleDelegationCallback", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	// -------------------------------------------------------------------------
	// Happy path
	// -------------------------------------------------------------------------

	it("reads response from R2, sends to Telegram, returns 200", async () => {
		const r2 = createMockR2();
		r2._store.set("sessions/tg-12345-100/current/metadata.json", JSON.stringify(METADATA));
		r2._store.set("sessions/tg-12345-100/current/response.md", "Here is your briefing.");
		r2._store.set("sessions/tg-12345-100/current/prompt.md", "Give me a briefing");
		const env = createTestEnv(r2);
		const deps = createMockDeps();
		const app = makeApp(env, deps);

		const res = await postCallback(app, env, { sessionId: "tg-12345-100" });

		expect(res.status).toBe(200);
		expect(deps.splitAndSendFn).toHaveBeenCalledWith(
			expect.objectContaining({ text: "Here is your briefing." }),
			expect.anything(),
			deps.sendMessage,
		);
	});

	// -------------------------------------------------------------------------
	// Validation
	// -------------------------------------------------------------------------

	it("returns 400 for invalid sessionId format (path traversal)", async () => {
		const env = createTestEnv();
		const deps = createMockDeps();
		const app = makeApp(env, deps);

		const res = await postCallback(app, env, { sessionId: "../../../etc/passwd" });

		expect(res.status).toBe(400);
		expect(deps.sendMessage).not.toHaveBeenCalled();
	});

	it("returns 400 for missing body", async () => {
		const env = createTestEnv();
		const deps = createMockDeps();
		const app = makeApp(env, deps);

		const res = await app.request(
			"/callback",
			{ method: "POST", body: "not json", headers: { "Content-Type": "application/json" } },
			env,
		);

		expect(res.status).toBe(400);
	});

	it("returns 404 for missing metadata", async () => {
		const env = createTestEnv();
		const deps = createMockDeps();
		const app = makeApp(env, deps);

		const res = await postCallback(app, env, { sessionId: "tg-12345-999" });

		expect(res.status).toBe(404);
	});

	// -------------------------------------------------------------------------
	// Empty/missing response handling
	// -------------------------------------------------------------------------

	it("sends timeout message when response is empty", async () => {
		const r2 = createMockR2();
		r2._store.set("sessions/tg-12345-100/current/metadata.json", JSON.stringify(METADATA));
		r2._store.set("sessions/tg-12345-100/current/response.md", "");
		const env = createTestEnv(r2);
		const deps = createMockDeps();
		const app = makeApp(env, deps);

		const res = await postCallback(app, env, { sessionId: "tg-12345-100" });

		expect(res.status).toBe(200);
		const body = (await res.json()) as { status: string };
		expect(body.status).toBe("timeout");
		expect(deps.sendMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				text: expect.stringContaining("wasn't able to complete"),
			}),
			expect.anything(),
		);
	});

	it("sends timeout message when response file is missing", async () => {
		const r2 = createMockR2();
		r2._store.set("sessions/tg-12345-100/current/metadata.json", JSON.stringify(METADATA));
		// No response.md
		const env = createTestEnv(r2);
		const deps = createMockDeps();
		const app = makeApp(env, deps);

		const res = await postCallback(app, env, { sessionId: "tg-12345-100" });

		expect(res.status).toBe(200);
		const body = (await res.json()) as { status: string };
		expect(body.status).toBe("timeout");
	});

	// -------------------------------------------------------------------------
	// Security invariants
	// -------------------------------------------------------------------------

	it("strips credential patterns from response (Invariant #1)", async () => {
		const fakeKey = `sk-${"a".repeat(32)}`;
		const r2 = createMockR2();
		r2._store.set("sessions/tg-12345-100/current/metadata.json", JSON.stringify(METADATA));
		r2._store.set("sessions/tg-12345-100/current/response.md", `Your key is ${fakeKey}`);
		r2._store.set("sessions/tg-12345-100/current/prompt.md", "Show config");
		const env = createTestEnv(r2);
		const deps = createMockDeps();
		const app = makeApp(env, deps);

		await postCallback(app, env, { sessionId: "tg-12345-100" });

		// splitAndSendFn receives the pre-filtered text (credential filter + PII scrub applied before step 8)
		const sentText = (
			(deps.splitAndSendFn as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as { text: string }
		).text;
		expect(sentText).not.toContain(fakeKey);
	});

	it("scrubs PII from response (Invariant #10)", async () => {
		const r2 = createMockR2();
		r2._store.set("sessions/tg-12345-100/current/metadata.json", JSON.stringify(METADATA));
		r2._store.set("sessions/tg-12345-100/current/response.md", "Call (555) 123-4567 for details.");
		r2._store.set("sessions/tg-12345-100/current/prompt.md", "Get info");
		const env = createTestEnv(r2);
		const deps = createMockDeps();
		const app = makeApp(env, deps);

		await postCallback(app, env, { sessionId: "tg-12345-100" });

		const sentText = (
			(deps.splitAndSendFn as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as { text: string }
		).text;
		expect(sentText).not.toContain("(555) 123-4567");
		expect(sentText).toContain("[PII_REDACTED]");
	});

	// -------------------------------------------------------------------------
	// Debug JSON line stripping
	// -------------------------------------------------------------------------

	it("strips debug JSON lines from response", async () => {
		const r2 = createMockR2();
		r2._store.set("sessions/tg-12345-100/current/metadata.json", JSON.stringify(METADATA));
		r2._store.set(
			"sessions/tg-12345-100/current/response.md",
			'{"time":"2026","level":"info","subsystem":"openclaw"}\nActual response here.',
		);
		r2._store.set("sessions/tg-12345-100/current/prompt.md", "Do something");
		const env = createTestEnv(r2);
		const deps = createMockDeps();
		const app = makeApp(env, deps);

		await postCallback(app, env, { sessionId: "tg-12345-100" });

		const sentText = (
			(deps.splitAndSendFn as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as { text: string }
		).text;
		expect(sentText).not.toContain('"subsystem"');
		expect(sentText).toContain("Actual response here.");
	});

	// -------------------------------------------------------------------------
	// Context persistence
	// -------------------------------------------------------------------------

	it("persists conversation context to R2", async () => {
		const r2 = createMockR2();
		r2._store.set("sessions/tg-12345-100/current/metadata.json", JSON.stringify(METADATA));
		r2._store.set("sessions/tg-12345-100/current/response.md", "Here is your answer.");
		r2._store.set("sessions/tg-12345-100/current/prompt.md", "Tell me something");
		const env = createTestEnv(r2);
		const deps = createMockDeps();
		const app = makeApp(env, deps);

		await postCallback(app, env, { sessionId: "tg-12345-100" });

		const contextPut = r2.put.mock.calls.find((c: string[]) => c[0].endsWith("context.json"));
		expect(contextPut).toBeDefined();
		const written = JSON.parse(contextPut?.[1] as string);
		expect(written).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ role: "user", content: "Tell me something" }),
				expect.objectContaining({ role: "assistant", content: "Here is your answer." }),
			]),
		);
	});

	it("blocks context write when credential detected (Invariant #5)", async () => {
		const fakeKey = `sk-${"a".repeat(32)}`;
		const r2 = createMockR2();
		r2._store.set("sessions/tg-12345-100/current/metadata.json", JSON.stringify(METADATA));
		r2._store.set("sessions/tg-12345-100/current/response.md", `Token: ${fakeKey}`);
		r2._store.set("sessions/tg-12345-100/current/prompt.md", `my key is ${fakeKey}`);
		const env = createTestEnv(r2);
		const deps = createMockDeps();
		const app = makeApp(env, deps);

		await postCallback(app, env, { sessionId: "tg-12345-100" });

		// context.json must NOT be written when a credential is present
		const contextPut = r2.put.mock.calls.find((c: string[]) => c[0].endsWith("context.json"));
		expect(contextPut).toBeUndefined();
	});

	it("appends to existing session context", async () => {
		const r2 = createMockR2();
		r2._store.set("sessions/tg-12345-100/current/metadata.json", JSON.stringify(METADATA));
		r2._store.set("sessions/tg-12345-100/current/response.md", "Second answer.");
		r2._store.set("sessions/tg-12345-100/current/prompt.md", "Second question");
		r2._store.set(
			"sessions/tg-12345-100/context.json",
			JSON.stringify([
				{ role: "user", content: "First question" },
				{ role: "assistant", content: "First answer." },
			]),
		);
		const env = createTestEnv(r2);
		const deps = createMockDeps();
		const app = makeApp(env, deps);

		await postCallback(app, env, { sessionId: "tg-12345-100" });

		const contextPut = r2.put.mock.calls.find((c: string[]) => c[0].endsWith("context.json"));
		expect(contextPut).toBeDefined();
		const written = JSON.parse(contextPut?.[1] as string);
		expect(written).toHaveLength(4);
		expect(written[0]).toEqual({ role: "user", content: "First question" });
		expect(written[2]).toEqual({ role: "user", content: "Second question" });
	});

	it("recovers from corrupted context.json", async () => {
		const r2 = createMockR2();
		r2._store.set("sessions/tg-12345-100/current/metadata.json", JSON.stringify(METADATA));
		r2._store.set("sessions/tg-12345-100/current/response.md", "Answer.");
		r2._store.set("sessions/tg-12345-100/current/prompt.md", "Question");
		r2._store.set("sessions/tg-12345-100/context.json", "not valid json {{{");
		const env = createTestEnv(r2);
		const deps = createMockDeps();
		const app = makeApp(env, deps);

		const res = await postCallback(app, env, { sessionId: "tg-12345-100" });

		expect(res.status).toBe(200);
		// Should still persist context (starting fresh)
		const contextPut = r2.put.mock.calls.find((c: string[]) => c[0].endsWith("context.json"));
		expect(contextPut).toBeDefined();
		const written = JSON.parse(contextPut?.[1] as string);
		expect(written).toHaveLength(2); // fresh: user + assistant only
	});

	it("truncates context exceeding SESSION_CONTEXT_MAX_BYTES (Invariant #4)", async () => {
		const r2 = createMockR2();
		r2._store.set("sessions/tg-12345-100/current/metadata.json", JSON.stringify(METADATA));
		r2._store.set("sessions/tg-12345-100/current/response.md", "Short answer.");
		r2._store.set("sessions/tg-12345-100/current/prompt.md", "Short question");
		// Pre-populate with huge context
		r2._store.set(
			"sessions/tg-12345-100/context.json",
			JSON.stringify([
				{ role: "user", content: "x".repeat(60_000) },
				{ role: "assistant", content: "y".repeat(60_000) },
			]),
		);
		const env = createTestEnv(r2);
		const deps = createMockDeps();
		const app = makeApp(env, deps);

		await postCallback(app, env, { sessionId: "tg-12345-100" });

		const contextPut = r2.put.mock.calls.find((c: string[]) => c[0].endsWith("context.json"));
		if (contextPut) {
			const written = contextPut[1] as string;
			expect(new TextEncoder().encode(written).length).toBeLessThanOrEqual(100_000);
		}
	});

	// -------------------------------------------------------------------------
	// Audit logging
	// -------------------------------------------------------------------------

	it("audit-logs telegram_delegation_complete on success", async () => {
		const r2 = createMockR2();
		r2._store.set("sessions/tg-12345-100/current/metadata.json", JSON.stringify(METADATA));
		r2._store.set("sessions/tg-12345-100/current/response.md", "Done.");
		r2._store.set("sessions/tg-12345-100/current/prompt.md", "Do it");
		const env = createTestEnv(r2);
		const deps = createMockDeps();
		const app = makeApp(env, deps);

		await postCallback(app, env, { sessionId: "tg-12345-100" });

		const db = env.DB as unknown as ReturnType<typeof makeDb>;
		const bindCalls = db.prepare.mock.results.flatMap(
			(r: { value: { bind: ReturnType<typeof vi.fn> } }) => r.value.bind.mock.calls,
		);
		const completeAction = bindCalls.find(
			(args: unknown[]) => args[1] === "telegram_delegation_complete",
		);
		expect(completeAction).toBeDefined();
	});

	it("sends typing indicator before response message", async () => {
		const r2 = createMockR2();
		r2._store.set("sessions/tg-12345-100/current/metadata.json", JSON.stringify(METADATA));
		r2._store.set("sessions/tg-12345-100/current/response.md", "Here is your answer.");
		const env = createTestEnv(r2);
		const deps = createMockDeps();

		// Track call order
		const callOrder: string[] = [];
		(deps.sendChatAction as ReturnType<typeof vi.fn>).mockImplementation(async () => {
			callOrder.push("chatAction");
		});
		(deps.splitAndSendFn as ReturnType<typeof vi.fn>).mockImplementation(async () => {
			callOrder.push("splitAndSend");
			return { chunks: 1, results: [{ content: '{"ok":true}' }] };
		});

		const app = makeApp(env, deps);
		const res = await postCallback(app, env, { sessionId: "tg-12345-100" });

		expect(res.status).toBe(200);
		expect(deps.sendChatAction).toHaveBeenCalled();
		expect(deps.splitAndSendFn).toHaveBeenCalled();
		expect(callOrder).toEqual(["chatAction", "splitAndSend"]);
	});

	it("still sends response even if typing indicator rejects", async () => {
		const r2 = createMockR2();
		r2._store.set("sessions/tg-12345-100/current/metadata.json", JSON.stringify(METADATA));
		r2._store.set("sessions/tg-12345-100/current/response.md", "Response works.");
		const env = createTestEnv(r2);
		const deps = createMockDeps();
		// Real sendTelegramChatAction never throws (internal try/catch), but the DI mock
		// can reject to verify the handler doesn't depend on that guarantee
		(deps.sendChatAction as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("Network fail"));

		const app = makeApp(env, deps);
		const res = await postCallback(app, env, { sessionId: "tg-12345-100" });

		expect(res.status).toBe(200);
		expect(deps.splitAndSendFn).toHaveBeenCalled();
	});

	it("does not send typing indicator on empty-response timeout path", async () => {
		const r2 = createMockR2();
		r2._store.set("sessions/tg-12345-100/current/metadata.json", JSON.stringify(METADATA));
		// No response.md — simulates timeout/empty response
		const env = createTestEnv(r2);
		const deps = createMockDeps();

		const app = makeApp(env, deps);
		const res = await postCallback(app, env, { sessionId: "tg-12345-100" });

		expect(res.status).toBe(200);
		// Typing indicator should NOT fire on the early-return timeout path
		expect(deps.sendChatAction).not.toHaveBeenCalled();
	});
});
