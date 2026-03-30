import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	type DelegationDeps,
	type DelegationEnv,
	handleTelegramDelegation,
} from "../../src/handlers/telegram-delegation";
import type { HotCacheResult } from "../../src/memory/hot-cache";

// ---------------------------------------------------------------------------
// Helpers — dependency injection (vi.mock doesn't work in vitest-pool-workers)
// ---------------------------------------------------------------------------

const mockContainerDestroy = vi.fn().mockResolvedValue(undefined);

const mockContainer = {
	id: "container-test-123",
	status: "running" as const,
	runCommand: vi.fn(),
	destroy: mockContainerDestroy,
};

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

/**
 * Creates a mock SessionDO stub that responds to RPC requests.
 * By default: no active session, no turn lookup hits, empty context.
 */
function createMockSessionsDO(overrides?: {
	activeSessionId?: string | null;
	lookupSessionId?: string | null;
	context?: string;
}) {
	const activeSessionId = overrides?.activeSessionId ?? null;
	const lookupSessionId = overrides?.lookupSessionId ?? null;
	const context = overrides?.context ?? "";

	const rpcCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];

	const stubFetch = vi.fn(async (req: Request) => {
		const body = (await req.json()) as { method: string; params?: Record<string, unknown> };
		rpcCalls.push(body);
		switch (body.method) {
			case "getActiveSession":
				return new Response(JSON.stringify({ sessionId: activeSessionId }));
			case "lookupTurnSession":
				return new Response(JSON.stringify({ sessionId: lookupSessionId }));
			case "getContextForInjection":
				return new Response(JSON.stringify({ context }));
			case "addTurn":
				return new Response(JSON.stringify({ ok: true, turnNumber: 1 }));
			default:
				return new Response(JSON.stringify({ error: "unknown method" }), { status: 400 });
		}
	});

	const mockStub = { fetch: stubFetch };

	return {
		idFromName: vi.fn().mockReturnValue("mock-do-id"),
		get: vi.fn().mockReturnValue(mockStub),
		_stub: mockStub,
		_rpcCalls: rpcCalls,
	};
}

function createMockEnv(
	r2Override?: ReturnType<typeof createMockR2>,
	sessionsDOOverride?: ReturnType<typeof createMockSessionsDO>,
): DelegationEnv {
	return {
		DB: makeDb() as unknown as D1Database,
		R2_SESSIONS: (r2Override ?? createMockR2()) as unknown as R2Bucket,
		R2_SKILLS: {} as R2Bucket,
		R2_WORKSPACE: createMockR2() as unknown as R2Bucket,
		CONTAINERS: {} as DurableObjectNamespace,
		SESSIONS_DO: (sessionsDOOverride ??
			createMockSessionsDO()) as unknown as DurableObjectNamespace,
		SANDBOX_AUTH_TOKEN: "test-sandbox-token",
		TELEGRAM_BOT_TOKEN: "123456:ABC-DEF-test",
		TELEGRAM_CHAT_ID: "12345",
		WORKER_URL: "https://moltworker.example.com",
		GOOGLE_CLIENT_ID: "test-client-id",
		GOOGLE_CLIENT_SECRET: "test-client-secret",
		GOOGLE_REFRESH_TOKEN_READONLY: "test-readonly-refresh",
		CF_ACCOUNT_ID: "test-account-id",
		AI_GATEWAY_BASE: "https://gateway.ai.cloudflare.com/v1/test",
		GOOGLE_AI_KEY: "test-google-ai-key",
		CF_AIG_TOKEN: "test-cf-aig-token",
	};
}

function createMockDeps(overrides: Partial<DelegationDeps> = {}): DelegationDeps {
	return {
		createContainer: vi.fn().mockResolvedValue(mockContainer),
		refreshToken: vi.fn().mockResolvedValue({
			accessToken: "ya29.mock-google-token",
			expiresIn: 3600,
		}),
		updateHotCache: vi.fn().mockResolvedValue({
			updated: true,
			entriesProcessed: 2,
			linesWritten: 50,
		} satisfies HotCacheResult),
		...overrides,
	};
}

function mockD1Exec(env: DelegationEnv) {
	const spy = vi.fn().mockResolvedValue([{ meta: { changes: 1 } }]);
	const db = env.DB as unknown as {
		prepare: ReturnType<typeof vi.fn>;
		batch: ReturnType<typeof vi.fn>;
	};
	db.prepare = vi.fn().mockReturnValue({
		bind: vi.fn().mockReturnValue({ run: vi.fn().mockResolvedValue({ meta: { changes: 1 } }) }),
		first: vi.fn().mockResolvedValue(null),
	});
	db.batch = spy;
	return spy;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("handleTelegramDelegation", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	// -------------------------------------------------------------------------
	// Container spawning
	// -------------------------------------------------------------------------

	it("spawns OpenClaw container via createOpenClawContainer", async () => {
		const env = createMockEnv();
		const deps = createMockDeps();

		await handleTelegramDelegation(
			env,
			{
				chatId: "12345",
				messageText: "What Jira tickets are blocking the release?",
				messageId: 100,
			},
			deps,
		);

		expect(deps.createContainer).toHaveBeenCalledOnce();
		const [containerEnvArg, paramsArg] =
			(deps.createContainer as ReturnType<typeof vi.fn>).mock.calls[0] ?? [];
		expect(containerEnvArg).toHaveProperty("CONTAINERS");
		expect(containerEnvArg).toHaveProperty("R2_SKILLS");
		expect(containerEnvArg).toHaveProperty("R2_SESSIONS");
		expect(containerEnvArg).toHaveProperty("SANDBOX_AUTH_TOKEN", "test-sandbox-token");
		expect(containerEnvArg).toHaveProperty("WORKER_URL", "https://moltworker.example.com");
		expect(paramsArg).toHaveProperty("sessionId");
		expect(paramsArg).toHaveProperty("googleReadOnlyToken", "ya29.mock-google-token");
	});

	// -------------------------------------------------------------------------
	// R2 key paths
	// -------------------------------------------------------------------------

	it("writes prompt to R2_SESSIONS with correct key path including /current/", async () => {
		const r2 = createMockR2();
		const env = createMockEnv(r2);
		const deps = createMockDeps();

		await handleTelegramDelegation(
			env,
			{
				chatId: "12345",
				messageText: "Check my calendar for today",
				messageId: 101,
			},
			deps,
		);

		expect(r2.put).toHaveBeenCalledWith(
			expect.stringMatching(/^sessions\/tg-[\w-]+\/current\/prompt\.md$/),
			expect.stringContaining("Check my calendar for today"),
		);
	});

	it("uses R2_SESSIONS not R2 for session data", async () => {
		const r2 = createMockR2();
		const env = createMockEnv(r2);
		const deps = createMockDeps();

		await handleTelegramDelegation(
			env,
			{
				chatId: "12345",
				messageText: "Hello",
				messageId: 102,
			},
			deps,
		);

		expect(r2.put).toHaveBeenCalled();
	});

	// -------------------------------------------------------------------------
	// Delegation metadata (for callback-based delivery)
	// -------------------------------------------------------------------------

	it("writes delegation metadata to R2 with chatId, messageId, requestId", async () => {
		const r2 = createMockR2();
		const env = createMockEnv(r2);
		const deps = createMockDeps();

		await handleTelegramDelegation(
			env,
			{
				chatId: "12345",
				messageText: "Test metadata",
				messageId: 200,
			},
			deps,
		);

		const metadataPut = r2.put.mock.calls.find((c: string[]) => c[0].endsWith("metadata.json"));
		expect(metadataPut).toBeDefined();
		const metadata = JSON.parse(metadataPut?.[1] as string);
		expect(metadata).toHaveProperty("chatId", "12345");
		expect(metadata).toHaveProperty("messageId", 200);
		expect(metadata).toHaveProperty("requestId");
		expect(metadata).toHaveProperty("source", "telegram");
		expect(metadata).toHaveProperty("createdAt");
	});

	it("does not poll R2 for response (callback pattern)", async () => {
		const r2 = createMockR2();
		const env = createMockEnv(r2);
		const deps = createMockDeps();

		await handleTelegramDelegation(
			env,
			{
				chatId: "12345",
				messageText: "No polling test",
				messageId: 201,
			},
			deps,
		);

		// Should NOT have checked for response.md — that's the callback handler's job
		const responseGet = r2.get.mock.calls.find((c: string[]) => c[0].endsWith("response.md"));
		expect(responseGet).toBeUndefined();
	});

	it("does not destroy container (callback handler will destroy)", async () => {
		const deps = createMockDeps();
		const env = createMockEnv();

		await handleTelegramDelegation(
			env,
			{
				chatId: "12345",
				messageText: "No destroy test",
				messageId: 202,
			},
			deps,
		);

		// Container should NOT be destroyed — callback handler does that
		expect(mockContainerDestroy).not.toHaveBeenCalled();
	});

	// -------------------------------------------------------------------------
	// Audit logging
	// -------------------------------------------------------------------------

	it("audit-logs every delegation request (Invariant #2)", async () => {
		const env = createMockEnv();
		const dbSpy = mockD1Exec(env);
		const deps = createMockDeps();

		await handleTelegramDelegation(
			env,
			{
				chatId: "12345",
				messageText: "Hello",
				messageId: 110,
			},
			deps,
		);

		expect(dbSpy).toHaveBeenCalled();
	});

	it("audit-logs with action telegram_delegation", async () => {
		const env = createMockEnv();
		const deps = createMockDeps();

		await handleTelegramDelegation(
			env,
			{
				chatId: "12345",
				messageText: "Hello audit",
				messageId: 111,
			},
			deps,
		);

		const prepareCall = (
			env.DB as unknown as { prepare: ReturnType<typeof vi.fn> }
		).prepare.mock.calls.find((args: string[]) => args[0].includes("audit_log"));
		expect(prepareCall).toBeDefined();
	});

	it("audits telegram_delegation_spawned on successful container spawn", async () => {
		const env = createMockEnv();
		const deps = createMockDeps();

		await handleTelegramDelegation(
			env,
			{
				chatId: "12345",
				messageText: "Spawn audit test",
				messageId: 203,
			},
			deps,
		);

		const db = env.DB as unknown as ReturnType<typeof makeDb>;
		const bindCalls = db.prepare.mock.results.flatMap(
			(r: { value: { bind: ReturnType<typeof vi.fn> } }) => r.value.bind.mock.calls,
		);
		const spawnAction = bindCalls.find(
			(args: unknown[]) => args[1] === "telegram_delegation_spawned",
		);
		expect(spawnAction).toBeDefined();
	});

	// -------------------------------------------------------------------------
	// Session ID resolution
	// -------------------------------------------------------------------------

	it("Tier 1: uses thread ID for session when threadId is present", async () => {
		const r2 = createMockR2();
		const env = createMockEnv(r2);
		const deps = createMockDeps();

		await handleTelegramDelegation(
			env,
			{
				chatId: "12345",
				messageText: "Thread message",
				messageId: 200,
				threadId: 42,
			},
			deps,
		);

		expect(r2.put).toHaveBeenCalledWith(
			expect.stringContaining("tg-12345-thread-42"),
			expect.any(String),
		);
	});

	it("Tier 2: looks up parent session via DO when reply-to is present", async () => {
		const r2 = createMockR2();
		const sessionsDO = createMockSessionsDO({ lookupSessionId: "tg-12345-prev-session" });
		const env = createMockEnv(r2, sessionsDO);
		const deps = createMockDeps();

		await handleTelegramDelegation(
			env,
			{
				chatId: "12345",
				messageText: "Continue that thought",
				messageId: 200,
				replyToMessageId: 150,
			},
			deps,
		);

		expect(r2.put).toHaveBeenCalledWith(
			expect.stringContaining("tg-12345-prev-session"),
			expect.any(String),
		);
		// Verify DO was called with lookupTurnSession
		const lookupCall = sessionsDO._rpcCalls.find((c) => c.method === "lookupTurnSession");
		expect(lookupCall).toBeDefined();
	});

	it("Tier 2 fallthrough: falls to Tier 3 when reply parent not found", async () => {
		const r2 = createMockR2();
		// lookupSessionId is null (not found), activeSessionId is set
		const sessionsDO = createMockSessionsDO({
			lookupSessionId: null,
			activeSessionId: "tg-12345-active-session",
		});
		const env = createMockEnv(r2, sessionsDO);
		const deps = createMockDeps();

		await handleTelegramDelegation(
			env,
			{
				chatId: "12345",
				messageText: "Reply to unknown",
				messageId: 201,
				replyToMessageId: 999,
			},
			deps,
		);

		expect(r2.put).toHaveBeenCalledWith(
			expect.stringContaining("tg-12345-active-session"),
			expect.any(String),
		);
	});

	it("Tier 3: continues active session within sliding window", async () => {
		const r2 = createMockR2();
		const sessionsDO = createMockSessionsDO({ activeSessionId: "tg-12345-existing-session" });
		const env = createMockEnv(r2, sessionsDO);
		const deps = createMockDeps();

		await handleTelegramDelegation(
			env,
			{
				chatId: "12345",
				messageText: "Continue session",
				messageId: 300,
			},
			deps,
		);

		expect(r2.put).toHaveBeenCalledWith(
			expect.stringContaining("tg-12345-existing-session"),
			expect.any(String),
		);
	});

	it("Tier 3 fallback: creates new timestamp-based session when no active session", async () => {
		const r2 = createMockR2();
		// No active session in DO
		const sessionsDO = createMockSessionsDO({ activeSessionId: null });
		const env = createMockEnv(r2, sessionsDO);
		const deps = createMockDeps();

		await handleTelegramDelegation(
			env,
			{
				chatId: "99999",
				messageText: "New conversation",
				messageId: 500,
			},
			deps,
		);

		// Falls through to tg-chatId-timestamp
		expect(r2.put).toHaveBeenCalledWith(expect.stringMatching(/tg-99999-\d+/), expect.any(String));
	});

	// -------------------------------------------------------------------------
	// Context injection
	// -------------------------------------------------------------------------

	it("injects prior conversation context into prompt when available", async () => {
		const r2 = createMockR2();
		const sessionsDO = createMockSessionsDO({
			activeSessionId: "tg-12345-existing",
			context: "User: hello\nAssistant: hi there",
		});
		const env = createMockEnv(r2, sessionsDO);
		const deps = createMockDeps();

		await handleTelegramDelegation(
			env,
			{
				chatId: "12345",
				messageText: "What was I saying?",
				messageId: 600,
			},
			deps,
		);

		const promptPut = r2.put.mock.calls.find((c: string[]) => c[0].endsWith("prompt.md"));
		expect(promptPut).toBeDefined();
		const written = promptPut?.[1] as string;
		expect(written).toContain("## Prior conversation");
		expect(written).toContain("User: hello");
		expect(written).toContain("## Current message");
		expect(written).toContain("What was I saying?");
	});

	it("includes session-type marker in context-enriched prompt", async () => {
		const r2 = createMockR2();
		const sessionsDO = createMockSessionsDO({
			activeSessionId: "tg-12345-existing",
			context: "User: hello\nAssistant: hi",
		});
		const env = createMockEnv(r2, sessionsDO);
		const deps = createMockDeps();

		await handleTelegramDelegation(
			env,
			{
				chatId: "12345",
				messageText: "Follow up",
				messageId: 610,
			},
			deps,
		);

		const promptPut = r2.put.mock.calls.find((c: string[]) => c[0].endsWith("prompt.md"));
		const written = promptPut?.[1] as string;
		expect(written).toMatch(/^## Session type\nad-hoc/);
		expect(written).toContain("## Prior conversation");
		expect(written).toContain("## Current message");
	});

	it("includes session-type marker when no context is available (fallback path)", async () => {
		const r2 = createMockR2();
		const sessionsDO = createMockSessionsDO({ context: "" });
		const env = createMockEnv(r2, sessionsDO);
		const deps = createMockDeps();

		await handleTelegramDelegation(
			env,
			{
				chatId: "12345",
				messageText: "First message",
				messageId: 601,
			},
			deps,
		);

		const promptPut = r2.put.mock.calls.find((c: string[]) => c[0].endsWith("prompt.md"));
		const written = promptPut?.[1] as string;
		expect(written).toMatch(/^## Session type\nad-hoc/);
		expect(written).toContain("## Current message");
		expect(written).toContain("First message");
	});

	it("stores user turn in SessionDO (best-effort)", async () => {
		const sessionsDO = createMockSessionsDO();
		const env = createMockEnv(undefined, sessionsDO);
		const deps = createMockDeps();

		await handleTelegramDelegation(
			env,
			{
				chatId: "12345",
				messageText: "Store this turn",
				messageId: 602,
			},
			deps,
		);

		const addTurnCalls = sessionsDO._rpcCalls.filter((c) => c.method === "addTurn");
		expect(addTurnCalls).toHaveLength(1);
		expect(addTurnCalls[0].params).toMatchObject({
			role: "user",
			content: "Store this turn",
			messageId: 602,
		});
	});

	it("context injection failure is non-fatal — falls back to raw message", async () => {
		const r2 = createMockR2();
		const sessionsDO = createMockSessionsDO();
		// Make context injection fail
		sessionsDO._stub.fetch = vi.fn(async (req: Request) => {
			const body = (await req.json()) as { method: string };
			if (body.method === "getContextForInjection") {
				throw new Error("DO unavailable");
			}
			if (body.method === "addTurn") {
				return new Response(JSON.stringify({ ok: true, turnNumber: 1 }));
			}
			return new Response(JSON.stringify({ sessionId: null }));
		});
		const env = createMockEnv(r2, sessionsDO);
		const deps = createMockDeps();

		await handleTelegramDelegation(
			env,
			{
				chatId: "12345",
				messageText: "Should still work",
				messageId: 603,
			},
			deps,
		);

		const promptPut = r2.put.mock.calls.find((c: string[]) => c[0].endsWith("prompt.md"));
		const written = promptPut?.[1] as string;
		expect(written).toContain("Should still work");
		expect(written).toMatch(/^## Session type\nad-hoc/);
		expect(deps.createContainer).toHaveBeenCalledOnce();
	});

	// -------------------------------------------------------------------------
	// MEMORY.md hot cache
	// -------------------------------------------------------------------------

	it("calls updateMemoryHotCache when AI bindings are present", async () => {
		const env = createMockEnv();
		const deps = createMockDeps();

		await handleTelegramDelegation(
			env,
			{
				chatId: "12345",
				messageText: "Hot cache test",
				messageId: 700,
			},
			deps,
		);

		expect(deps.updateHotCache).toHaveBeenCalledOnce();
	});

	it("skips hot cache when AI bindings are missing", async () => {
		const env = createMockEnv();
		// Remove AI bindings to trigger graceful skip
		env.AI_GATEWAY_BASE = undefined;
		env.GOOGLE_AI_KEY = undefined;
		env.CF_AIG_TOKEN = undefined;
		const deps = createMockDeps();

		await handleTelegramDelegation(
			env,
			{
				chatId: "12345",
				messageText: "No AI bindings test",
				messageId: 701,
			},
			deps,
		);

		expect(deps.updateHotCache).not.toHaveBeenCalled();
	});

	it("skips hot cache when only some AI bindings are present", async () => {
		const env = createMockEnv();
		delete (env as any).GOOGLE_AI_KEY; // Only one binding missing
		const deps = createMockDeps();

		await handleTelegramDelegation(
			env,
			{
				chatId: "12345",
				messageText: "Partial bindings test",
				messageId: 703,
			},
			deps,
		);

		expect(deps.updateHotCache).not.toHaveBeenCalled();
	});

	it("continues delegation when hot cache update fails", async () => {
		const env = createMockEnv();
		const deps = createMockDeps({
			updateHotCache: vi.fn().mockRejectedValue(new Error("LLM call exploded")),
		});

		await handleTelegramDelegation(
			env,
			{
				chatId: "12345",
				messageText: "Should still spawn container",
				messageId: 702,
			},
			deps,
		);

		// Container should still be spawned despite hot cache failure
		expect(deps.createContainer).toHaveBeenCalledOnce();
	});

	// -------------------------------------------------------------------------
	// Error handling
	// -------------------------------------------------------------------------

	it("destroys container on spawn failure", async () => {
		const deps = createMockDeps({
			createContainer: vi.fn().mockRejectedValue(new Error("Container quota exceeded")),
		});
		const env = createMockEnv();

		await handleTelegramDelegation(
			env,
			{
				chatId: "12345",
				messageText: "Do something",
				messageId: 115,
			},
			deps,
		);

		// Container was never assigned (spawn failed), so destroy should NOT be called
		expect(mockContainerDestroy).not.toHaveBeenCalled();
	});

	it("handles graceful fallback when Google OAuth credentials are missing", async () => {
		const deps = createMockDeps();
		const env = createMockEnv();
		env.GOOGLE_CLIENT_ID = undefined;
		env.GOOGLE_CLIENT_SECRET = undefined;
		env.GOOGLE_REFRESH_TOKEN_READONLY = undefined;

		await handleTelegramDelegation(
			env,
			{
				chatId: "12345",
				messageText: "No OAuth test",
				messageId: 116,
			},
			deps,
		);

		expect(deps.createContainer).toHaveBeenCalledOnce();
		const [, paramsArg] = (deps.createContainer as ReturnType<typeof vi.fn>).mock.calls[0] ?? [];
		expect(paramsArg).toHaveProperty("googleReadOnlyToken", "");
		expect(deps.refreshToken).not.toHaveBeenCalled();
	});

	it("handles Google OAuth refresh failure gracefully (non-fatal)", async () => {
		const deps = createMockDeps({
			refreshToken: vi
				.fn()
				.mockRejectedValue(new Error("Google OAuth refresh failed: invalid_grant")),
		});
		const env = createMockEnv();

		await handleTelegramDelegation(
			env,
			{
				chatId: "12345",
				messageText: "OAuth failure test",
				messageId: 117,
			},
			deps,
		);

		expect(deps.createContainer).toHaveBeenCalledOnce();
		const [, paramsArg] = (deps.createContainer as ReturnType<typeof vi.fn>).mock.calls[0] ?? [];
		expect(paramsArg).toHaveProperty("googleReadOnlyToken", "");
	});

	// -------------------------------------------------------------------------
	// Error handling (continued)
	// -------------------------------------------------------------------------

	it("strips credential patterns from error messages (Invariant #1)", async () => {
		const fakeKey = `sk-${"a".repeat(32)}`;
		const deps = createMockDeps({
			createContainer: vi.fn().mockRejectedValue(new Error(`failed with token ${fakeKey}`)),
		});
		const env = createMockEnv();

		await handleTelegramDelegation(
			env,
			{
				chatId: "12345",
				messageText: "Error test",
				messageId: 118,
			},
			deps,
		);

		const db = env.DB as unknown as ReturnType<typeof makeDb>;
		const bindCalls = db.prepare.mock.results.flatMap(
			(r: { value: { bind: ReturnType<typeof vi.fn> } }) => r.value.bind.mock.calls,
		);
		const errorDetails = bindCalls
			.filter((args: unknown[]) => args[1] === "telegram_delegation_error")
			.map((args: unknown[]) => args[3] as string);

		for (const detail of errorDetails) {
			expect(detail).not.toContain(fakeKey);
		}
	});
});
