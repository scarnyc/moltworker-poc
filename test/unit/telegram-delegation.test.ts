import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	type DelegationDeps,
	type DelegationEnv,
	handleTelegramDelegation,
} from "../../src/handlers/telegram-delegation";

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

function createMockEnv(r2Override?: ReturnType<typeof createMockR2>): DelegationEnv {
	return {
		DB: makeDb() as unknown as D1Database,
		R2_SESSIONS: (r2Override ?? createMockR2()) as unknown as R2Bucket,
		R2_SKILLS: {} as R2Bucket,
		CONTAINERS: {} as DurableObjectNamespace,
		SANDBOX_AUTH_TOKEN: "test-sandbox-token",
		TELEGRAM_BOT_TOKEN: "123456:ABC-DEF-test",
		TELEGRAM_CHAT_ID: "12345",
		WORKER_URL: "https://moltworker.example.com",
		GOOGLE_CLIENT_ID: "test-client-id",
		GOOGLE_CLIENT_SECRET: "test-client-secret",
		GOOGLE_REFRESH_TOKEN_READONLY: "test-readonly-refresh",
	};
}

function createMockDeps(overrides: Partial<DelegationDeps> = {}): DelegationDeps {
	return {
		createContainer: vi.fn().mockResolvedValue(mockContainer),
		refreshToken: vi.fn().mockResolvedValue({
			accessToken: "ya29.mock-google-token",
			expiresIn: 3600,
		}),
		poll: vi.fn().mockResolvedValue("Here is your response, Chief."),
		sendMessage: vi.fn().mockResolvedValue({ content: '{"ok":true}' }),
		sendAck: vi.fn().mockResolvedValue(undefined),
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
	// R2 key paths (bug fix: uses R2_SESSIONS with /current/ prefix)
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
			"Check my calendar for today",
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

		// R2_SESSIONS should have been used for both prompt write and context
		expect(r2.put).toHaveBeenCalled();
		expect(r2.get).toHaveBeenCalled();
	});

	// -------------------------------------------------------------------------
	// Acknowledgment
	// -------------------------------------------------------------------------

	it("sends acknowledgment via injected sendAck dep", async () => {
		const env = createMockEnv();
		const deps = createMockDeps();

		await handleTelegramDelegation(
			env,
			{
				chatId: "12345",
				messageText: "What's blocking?",
				messageId: 103,
			},
			deps,
		);

		expect(deps.sendAck).toHaveBeenCalledOnce();
		expect(deps.sendAck).toHaveBeenCalledWith(env, "12345", 103);
	});

	// -------------------------------------------------------------------------
	// Response polling and delivery
	// -------------------------------------------------------------------------

	it("polls R2 for response and delivers filtered response via Telegram", async () => {
		const deps = createMockDeps({
			poll: vi.fn().mockResolvedValue("Here is your briefing, Chief."),
		});
		const env = createMockEnv();

		await handleTelegramDelegation(
			env,
			{
				chatId: "12345",
				messageText: "Give me a briefing",
				messageId: 104,
			},
			deps,
		);

		expect(deps.poll).toHaveBeenCalledOnce();
		expect(deps.sendMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				text: expect.stringContaining("Here is your briefing"),
			}),
			env,
		);
	});

	it("sends timeout notification when poll returns null", async () => {
		const deps = createMockDeps({
			poll: vi.fn().mockResolvedValue(null),
		});
		const env = createMockEnv();

		await handleTelegramDelegation(
			env,
			{
				chatId: "12345",
				messageText: "Do something complex",
				messageId: 105,
			},
			deps,
		);

		expect(deps.sendMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				text: expect.stringContaining("wasn't able to complete"),
			}),
			env,
		);
	});

	// -------------------------------------------------------------------------
	// Security invariants
	// -------------------------------------------------------------------------

	it("strips credential patterns from response before Telegram send (Invariant #1)", async () => {
		const fakeKey = `sk-${"a".repeat(32)}`;
		const deps = createMockDeps({
			poll: vi.fn().mockResolvedValue(`Your key is ${fakeKey}`),
		});
		const env = createMockEnv();

		await handleTelegramDelegation(
			env,
			{
				chatId: "12345",
				messageText: "Show config",
				messageId: 106,
			},
			deps,
		);

		const sentText = (
			(deps.sendMessage as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as { text: string }
		).text;
		expect(sentText).not.toContain(fakeKey);
	});

	it("scrubs PII from response before Telegram send (Invariant #10)", async () => {
		const deps = createMockDeps({
			poll: vi.fn().mockResolvedValue("Call (555) 123-4567 for details."),
		});
		const env = createMockEnv();

		await handleTelegramDelegation(
			env,
			{
				chatId: "12345",
				messageText: "Get contact info",
				messageId: 107,
			},
			deps,
		);

		const sentText = (
			(deps.sendMessage as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as { text: string }
		).text;
		expect(sentText).not.toContain("(555) 123-4567");
		expect(sentText).toContain("[PII_REDACTED]");
	});

	it("blocks context write to R2 when credential is detected (Invariant #5)", async () => {
		const fakeKey = `sk-${"a".repeat(32)}`;
		const deps = createMockDeps({
			poll: vi.fn().mockResolvedValue(`Token: ${fakeKey}`),
		});
		const r2 = createMockR2();
		const env = createMockEnv(r2);

		await handleTelegramDelegation(
			env,
			{
				chatId: "12345",
				messageText: `my key is ${fakeKey}`,
				messageId: 108,
			},
			deps,
		);

		// context.json must NOT be written when a credential is present
		const contextPut = r2.put.mock.calls.find((c: string[]) => c[0].endsWith("context.json"));
		expect(contextPut).toBeUndefined();
	});

	it("enforces memory size cap on session context (Invariant #4)", async () => {
		const r2 = createMockR2();
		// Pre-populate with huge context
		const hugeHistory = "x".repeat(150_000);
		r2._store.set(
			"sessions/tg-12345-104/context.json",
			JSON.stringify([
				{ role: "user", content: hugeHistory },
				{ role: "assistant", content: "ok" },
			]),
		);
		const env = createMockEnv(r2);
		const deps = createMockDeps();

		await handleTelegramDelegation(
			env,
			{
				chatId: "12345",
				messageText: "Continue",
				messageId: 109,
				replyToMessageId: 104,
			},
			deps,
		);

		// context.json write should be within the cap
		const contextPutCall = r2.put.mock.calls.find((c: string[]) => c[0].endsWith("context.json"));
		if (contextPutCall) {
			const written = contextPutCall[1] as string;
			expect(new TextEncoder().encode(written).length).toBeLessThanOrEqual(100_000);
		}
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

	// -------------------------------------------------------------------------
	// Session context persistence
	// -------------------------------------------------------------------------

	it("persists assistant response to session context", async () => {
		const deps = createMockDeps({
			poll: vi.fn().mockResolvedValue("Here is your answer."),
		});
		const r2 = createMockR2();
		const env = createMockEnv(r2);

		await handleTelegramDelegation(
			env,
			{
				chatId: "12345",
				messageText: "Tell me something",
				messageId: 112,
			},
			deps,
		);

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

	it("loads existing session context for follow-up conversations", async () => {
		const r2 = createMockR2();
		r2._store.set(
			"sessions/tg-12345-101/context.json",
			JSON.stringify([{ role: "user", content: "previous msg" }]),
		);
		const env = createMockEnv(r2);
		const deps = createMockDeps();

		await handleTelegramDelegation(
			env,
			{
				chatId: "12345",
				messageText: "Tell me more about that",
				messageId: 102,
				replyToMessageId: 101,
			},
			deps,
		);

		expect(r2.get).toHaveBeenCalledWith(expect.stringMatching(/context\.json$/));
	});

	it("recovers gracefully from malformed session context JSON", async () => {
		const r2 = createMockR2();
		// Pre-populate with invalid JSON
		r2._store.set("sessions/tg-12345-101/context.json", "not valid json {{{");
		const env = createMockEnv(r2);
		const deps = createMockDeps();

		await handleTelegramDelegation(
			env,
			{
				chatId: "12345",
				messageText: "Follow up",
				messageId: 102,
				replyToMessageId: 101,
			},
			deps,
		);

		// Should still complete successfully with empty context
		expect(deps.createContainer).toHaveBeenCalledOnce();
		expect(deps.poll).toHaveBeenCalledOnce();
	});

	it("uses reply-to message ID as session seed for follow-up conversations", async () => {
		const r2 = createMockR2();
		const env = createMockEnv(r2);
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
			expect.stringMatching(/tg-12345-150/),
			"Continue that thought",
		);
	});

	it("resolves new session ID from chatId + messageId when no reply", async () => {
		const r2 = createMockR2();
		const env = createMockEnv(r2);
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

		expect(r2.put).toHaveBeenCalledWith(expect.stringMatching(/tg-99999-500/), "New conversation");
	});

	// -------------------------------------------------------------------------
	// Container cleanup
	// -------------------------------------------------------------------------

	it("destroys container after polling completes", async () => {
		const deps = createMockDeps();
		const env = createMockEnv();

		await handleTelegramDelegation(
			env,
			{
				chatId: "12345",
				messageText: "Test cleanup",
				messageId: 113,
			},
			deps,
		);

		expect(mockContainerDestroy).toHaveBeenCalledOnce();
	});

	it("destroys container on timeout path", async () => {
		const deps = createMockDeps({
			poll: vi.fn().mockResolvedValue(null),
		});
		const env = createMockEnv();

		await handleTelegramDelegation(
			env,
			{
				chatId: "12345",
				messageText: "Timeout test",
				messageId: 114,
			},
			deps,
		);

		expect(mockContainerDestroy).toHaveBeenCalledOnce();
	});

	it("destroys container when poll throws after successful spawn", async () => {
		const deps = createMockDeps({
			poll: vi.fn().mockRejectedValue(new Error("R2 polling failed after 5 consecutive errors")),
		});
		const env = createMockEnv();

		await handleTelegramDelegation(
			env,
			{
				chatId: "12345",
				messageText: "Poll failure test",
				messageId: 119,
			},
			deps,
		);

		// Container was created, so it should be destroyed in catch block
		expect(mockContainerDestroy).toHaveBeenCalledOnce();
		// User should still be notified
		expect(deps.sendMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				text: expect.stringContaining("something went wrong"),
			}),
			env,
		);
	});

	// -------------------------------------------------------------------------
	// Error handling
	// -------------------------------------------------------------------------

	it("sends error notification on container spawn failure", async () => {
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

		expect(deps.sendMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				text: expect.stringContaining("something went wrong"),
			}),
			env,
		);
	});

	it("handles graceful fallback when Google OAuth credentials are missing", async () => {
		const deps = createMockDeps();
		const env = createMockEnv();
		// Remove OAuth credentials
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

		// Should still spawn container (with empty google token)
		expect(deps.createContainer).toHaveBeenCalledOnce();
		const [, paramsArg] = (deps.createContainer as ReturnType<typeof vi.fn>).mock.calls[0] ?? [];
		expect(paramsArg).toHaveProperty("googleReadOnlyToken", "");

		// refreshToken should NOT have been called (credentials missing)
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

		// Should still spawn container (with empty google token)
		expect(deps.createContainer).toHaveBeenCalledOnce();
		const [, paramsArg] = (deps.createContainer as ReturnType<typeof vi.fn>).mock.calls[0] ?? [];
		expect(paramsArg).toHaveProperty("googleReadOnlyToken", "");
	});

	// -------------------------------------------------------------------------
	// Poll audit events (telegram_delegation_poll_start / poll_done)
	// -------------------------------------------------------------------------

	it("audit-logs telegram_delegation_poll_start before polling begins", async () => {
		const env = createMockEnv();
		const deps = createMockDeps();

		await handleTelegramDelegation(
			env,
			{
				chatId: "12345",
				messageText: "Check poll start audit",
				messageId: 200,
			},
			deps,
		);

		// All prepare() calls return the same mock chain, so bind() accumulates
		// all calls in a single mock. Extract from the first result's bind mock.
		const db = env.DB as unknown as ReturnType<typeof makeDb>;
		const bindMock = db.prepare.mock.results[0]?.value.bind as ReturnType<typeof vi.fn>;
		const pollStartCalls = bindMock.mock.calls.filter(
			(args: unknown[]) => args[1] === "telegram_delegation_poll_start",
		);
		expect(pollStartCalls.length).toBeGreaterThanOrEqual(1);

		const details = JSON.parse(pollStartCalls[0][3] as string);
		expect(details).toHaveProperty("sessionId");
		expect(details).toHaveProperty("responseKey");
		expect(details).toHaveProperty("timeoutMs");
		expect(typeof details.timeoutMs).toBe("number");
	});

	it("audit-logs telegram_delegation_poll_done with outcome 'found' when poll returns content", async () => {
		const env = createMockEnv();
		const deps = createMockDeps({
			poll: vi.fn().mockResolvedValue("Response from agent"),
		});

		await handleTelegramDelegation(
			env,
			{
				chatId: "12345",
				messageText: "Check poll done found",
				messageId: 201,
			},
			deps,
		);

		const db = env.DB as unknown as ReturnType<typeof makeDb>;
		const bindMock = db.prepare.mock.results[0]?.value.bind as ReturnType<typeof vi.fn>;
		const pollDoneCalls = bindMock.mock.calls.filter(
			(args: unknown[]) => args[1] === "telegram_delegation_poll_done",
		);
		expect(pollDoneCalls.length).toBeGreaterThanOrEqual(1);

		const details = JSON.parse(pollDoneCalls[0][3] as string);
		expect(details.outcome).toBe("found");
		expect(details.responseLength).toBe("Response from agent".length);
		expect(details).toHaveProperty("sessionId");
	});

	it("audit-logs telegram_delegation_poll_done with outcome 'timeout' when poll returns null", async () => {
		const env = createMockEnv();
		const deps = createMockDeps({
			poll: vi.fn().mockResolvedValue(null),
		});

		await handleTelegramDelegation(
			env,
			{
				chatId: "12345",
				messageText: "Check poll done timeout",
				messageId: 202,
			},
			deps,
		);

		const db = env.DB as unknown as ReturnType<typeof makeDb>;
		const bindMock = db.prepare.mock.results[0]?.value.bind as ReturnType<typeof vi.fn>;
		const pollDoneCalls = bindMock.mock.calls.filter(
			(args: unknown[]) => args[1] === "telegram_delegation_poll_done",
		);
		expect(pollDoneCalls.length).toBeGreaterThanOrEqual(1);

		const details = JSON.parse(pollDoneCalls[0][3] as string);
		expect(details.outcome).toBe("timeout");
		expect(details.responseLength).toBe(0);
	});

	// -------------------------------------------------------------------------
	// Timeout sendMessage error isolation
	// -------------------------------------------------------------------------

	it("does not propagate timeout sendMessage errors to outer catch", async () => {
		const sendMessageSpy = vi
			.fn()
			.mockRejectedValueOnce(new Error("Telegram API 502 Bad Gateway"));
		const deps = createMockDeps({
			poll: vi.fn().mockResolvedValue(null),
			sendMessage: sendMessageSpy,
		});
		const env = createMockEnv();
		const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		await handleTelegramDelegation(
			env,
			{
				chatId: "12345",
				messageText: "Timeout send failure test",
				messageId: 203,
			},
			deps,
		);

		// The timeout sendMessage should have been called and failed
		expect(sendMessageSpy).toHaveBeenCalledOnce();

		// Error should be logged via console.error (timeout notification failure)
		expect(consoleSpy).toHaveBeenCalledWith(
			expect.stringContaining("Failed to send timeout notification"),
		);

		// The outer catch block should NOT have sent a second "something went wrong" message
		// because the timeout path caught its own error. sendMessage was called exactly once
		// (the failed timeout notification), not twice.
		expect(sendMessageSpy).toHaveBeenCalledTimes(1);

		consoleSpy.mockRestore();
	});

	// -------------------------------------------------------------------------
	// Success-path sendMessage failure isolation
	// -------------------------------------------------------------------------

	it("success-path sendMessage failure does not propagate to outer catch", async () => {
		const sendMessageSpy = vi
			.fn()
			.mockRejectedValueOnce(new Error("Telegram API 429 Too Many Requests"));
		const deps = createMockDeps({
			poll: vi.fn().mockResolvedValue("Agent completed the task."),
			sendMessage: sendMessageSpy,
		});
		const env = createMockEnv();
		const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		await handleTelegramDelegation(
			env,
			{
				chatId: "12345",
				messageText: "Success send failure test",
				messageId: 300,
			},
			deps,
		);

		// sendMessage should have been called exactly once (the failed delivery),
		// NOT a second time with "something went wrong" from the outer catch
		expect(sendMessageSpy).toHaveBeenCalledTimes(1);

		// The error should be logged
		expect(consoleSpy).toHaveBeenCalledWith(
			expect.stringContaining("Failed to deliver response to Telegram"),
		);

		// A telegram_delegation_send_failed audit event should have been logged
		const db = env.DB as unknown as ReturnType<typeof makeDb>;
		const bindMock = db.prepare.mock.results[0]?.value.bind as ReturnType<typeof vi.fn>;
		const sendFailedCalls = bindMock.mock.calls.filter(
			(args: unknown[]) => args[1] === "telegram_delegation_send_failed",
		);
		expect(sendFailedCalls.length).toBeGreaterThanOrEqual(1);

		const details = JSON.parse(sendFailedCalls[0][3] as string);
		expect(details).toHaveProperty("sessionId");
		expect(details).toHaveProperty("error");
		expect(details).toHaveProperty("responseLength");
		expect(details.error).toContain("429");

		consoleSpy.mockRestore();
	});

	// -------------------------------------------------------------------------
	// Fail-closed initial audit path
	// -------------------------------------------------------------------------

	it("fails closed when initial audit log throws — sends unavailable message and returns early", async () => {
		const env = createMockEnv();
		const deps = createMockDeps();

		// Make DB.batch throw to simulate initial audit failure
		const db = env.DB as unknown as ReturnType<typeof makeDb>;
		db.batch = vi.fn().mockRejectedValue(new Error("D1 unavailable"));

		const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		await handleTelegramDelegation(
			env,
			{
				chatId: "12345",
				messageText: "Audit failure test",
				messageId: 301,
			},
			deps,
		);

		// Should send "Service temporarily unavailable" message
		expect(deps.sendMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				text: expect.stringContaining("Service temporarily unavailable"),
			}),
			env,
		);

		// The unavailable message should NOT include parseMode
		const sendCall = (deps.sendMessage as ReturnType<typeof vi.fn>).mock.calls[0];
		const messagePayload = sendCall?.[0] as Record<string, unknown>;
		expect(messagePayload).not.toHaveProperty("parseMode");
		expect(messagePayload).not.toHaveProperty("parse_mode");

		// Should return early — never call createContainer or poll
		expect(deps.createContainer).not.toHaveBeenCalled();
		expect(deps.poll).not.toHaveBeenCalled();

		// Should log the security-critical audit failure
		expect(consoleSpy).toHaveBeenCalledWith(
			expect.stringContaining("SECURITY: initial audit failed"),
		);

		consoleSpy.mockRestore();
	});

	// -------------------------------------------------------------------------
	// R2 context write failure is non-fatal
	// -------------------------------------------------------------------------

	it("R2 context write failure is non-fatal — does not send error message to user", async () => {
		const r2 = createMockR2();
		const env = createMockEnv(r2);
		const deps = createMockDeps({
			poll: vi.fn().mockResolvedValue("Here is your answer."),
		});

		// Allow the prompt write and initial get to succeed, but fail the context.json put
		const originalPut = r2.put;
		let callCount = 0;
		r2.put = vi.fn(async (key: string, value: string) => {
			callCount++;
			if (key.endsWith("context.json")) {
				throw new Error("R2 write timeout");
			}
			return originalPut(key, value);
		}) as typeof r2.put;

		const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		await handleTelegramDelegation(
			env,
			{
				chatId: "12345",
				messageText: "Context write failure test",
				messageId: 302,
			},
			deps,
		);

		// sendMessage should have been called exactly once — the successful response delivery
		expect(deps.sendMessage).toHaveBeenCalledTimes(1);
		const sentPayload = (deps.sendMessage as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as {
			text: string;
		};
		expect(sentPayload.text).toContain("Here is your answer");
		// NOT "something went wrong"
		expect(sentPayload.text).not.toContain("something went wrong");

		// The context write error should be logged
		expect(consoleSpy).toHaveBeenCalledWith(
			expect.stringContaining("Non-critical: failed to persist session context"),
		);

		// telegram_delegation_complete audit should still be logged (via logBestEffort)
		const db = env.DB as unknown as ReturnType<typeof makeDb>;
		const bindMock = db.prepare.mock.results[0]?.value.bind as ReturnType<typeof vi.fn>;
		const completeCalls = bindMock.mock.calls.filter(
			(args: unknown[]) => args[1] === "telegram_delegation_complete",
		);
		expect(completeCalls.length).toBeGreaterThanOrEqual(1);

		consoleSpy.mockRestore();
	});

	// -------------------------------------------------------------------------
	// No parseMode in fallback messages
	// -------------------------------------------------------------------------

	it("timeout message does not include parseMode", async () => {
		const deps = createMockDeps({
			poll: vi.fn().mockResolvedValue(null),
		});
		const env = createMockEnv();

		await handleTelegramDelegation(
			env,
			{
				chatId: "12345",
				messageText: "Timeout parseMode test",
				messageId: 204,
			},
			deps,
		);

		const sendCall = (deps.sendMessage as ReturnType<typeof vi.fn>).mock.calls[0];
		const messagePayload = sendCall?.[0] as Record<string, unknown>;
		expect(messagePayload).not.toHaveProperty("parseMode");
		expect(messagePayload).not.toHaveProperty("parse_mode");
	});

	it("error handler message does not include parseMode", async () => {
		const deps = createMockDeps({
			createContainer: vi.fn().mockRejectedValue(new Error("Spawn failure")),
		});
		const env = createMockEnv();

		await handleTelegramDelegation(
			env,
			{
				chatId: "12345",
				messageText: "Error parseMode test",
				messageId: 205,
			},
			deps,
		);

		const sendCall = (deps.sendMessage as ReturnType<typeof vi.fn>).mock.calls[0];
		const messagePayload = sendCall?.[0] as Record<string, unknown>;
		expect(messagePayload).not.toHaveProperty("parseMode");
		expect(messagePayload).not.toHaveProperty("parse_mode");
		// Verify it's the error message
		expect(messagePayload.text).toContain("something went wrong");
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

		// The error audit log should not contain the credential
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
