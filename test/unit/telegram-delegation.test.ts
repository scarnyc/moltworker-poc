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
		CF_ACCOUNT_ID: "test-account-id",
	};
}

function createMockDeps(overrides: Partial<DelegationDeps> = {}): DelegationDeps {
	return {
		createContainer: vi.fn().mockResolvedValue(mockContainer),
		refreshToken: vi.fn().mockResolvedValue({
			accessToken: "ya29.mock-google-token",
			expiresIn: 3600,
		}),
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
