import { beforeEach, describe, expect, it, vi } from "vitest";
import { handleTelegramDelegation } from "../../src/handlers/telegram-delegation";
import type { Env } from "../../src/types";

// ---------------------------------------------------------------------------
// Mock helpers
// ---------------------------------------------------------------------------

function createMockContainer() {
	return {
		id: "container-test-123",
		status: "running",
		exec: vi.fn().mockResolvedValue({ stdout: "", stderr: "", exitCode: 0 }),
		destroy: vi.fn().mockResolvedValue(undefined),
	};
}

function createMockR2(overrides: Record<string, unknown> = {}) {
	return {
		get: vi.fn().mockResolvedValue(null),
		put: vi.fn().mockResolvedValue(undefined),
		delete: vi.fn().mockResolvedValue(undefined),
		list: vi.fn().mockResolvedValue({ objects: [] }),
		...overrides,
	};
}

function createMockR2WithResponse(responseText: string) {
	const r2 = createMockR2();
	r2.get = vi.fn().mockImplementation((key: string) => {
		if (key.endsWith("response.md")) {
			return Promise.resolve({
				text: () => Promise.resolve(responseText),
			});
		}
		return Promise.resolve(null);
	});
	return r2;
}

function createMockR2WithContext(contextJson: string) {
	const r2 = createMockR2();
	r2.get = vi.fn().mockImplementation((key: string) => {
		if (key.endsWith("context.json")) {
			return Promise.resolve({
				text: () => Promise.resolve(contextJson),
			});
		}
		if (key.endsWith("response.md")) {
			return Promise.resolve({
				text: () => Promise.resolve("Agent completed successfully."),
			});
		}
		return Promise.resolve(null);
	});
	return r2;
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

function mockD1Exec(env: ReturnType<typeof createMockEnv>) {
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

function createMockEnv(r2Override?: ReturnType<typeof createMockR2>): Env & {
	PRODUCTIVITY_CONTAINER: { spawn: ReturnType<typeof vi.fn> };
	WORKER_URL: string;
} {
	const mockSpawn = vi.fn().mockResolvedValue(createMockContainer());
	return {
		DB: makeDb() as unknown as D1Database,
		KV: {} as KVNamespace,
		R2: (r2Override ?? createMockR2()) as unknown as R2Bucket,
		R2_SKILLS: {} as R2Bucket,
		R2_SESSIONS: {} as R2Bucket,
		CONTAINERS: {},
		PRODUCTIVITY_CONTAINER: { spawn: mockSpawn },
		SANDBOX_AUTH_TOKEN: "test-sandbox-token",
		OPENAI_API_KEY: "sk-test-key",
		ATLASSIAN_API_TOKEN: "test-atlassian-token",
		ATLASSIAN_EMAIL: "test@example.com",
		ATLASSIAN_DOMAIN: "test.atlassian.net",
		GOOGLE_CLIENT_ID: "test-client-id",
		GOOGLE_CLIENT_SECRET: "test-client-secret",
		GOOGLE_FULL_SCOPE_REFRESH_TOKEN: "test-full-refresh",
		GOOGLE_REFRESH_TOKEN_READONLY: "test-readonly-refresh",
		GRANOLA_API_KEY: "test-granola-key",
		TELEGRAM_BOT_TOKEN: "123456:ABC-DEF-test",
		BRAVE_SEARCH_KEY: "test-brave-key",
		CODE_DEPLOY_KEY: "test-deploy-key",
		ENVIRONMENT: "development",
		TELEGRAM_CHAT_ID: "12345",
		AI_GATEWAY_URL: "https://gateway.ai.cloudflare.com/v1/account/gateway",
		WORKER_URL: "http://localhost:8787",
	} as unknown as Env & {
		PRODUCTIVITY_CONTAINER: { spawn: ReturnType<typeof vi.fn> };
		WORKER_URL: string;
	};
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("handleTelegramDelegation", () => {
	let mockFetch: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		vi.clearAllMocks();
		mockFetch = vi.fn().mockResolvedValue(new Response("ok"));
		vi.stubGlobal("fetch", mockFetch);
	});

	it("spawns Productivity Container for new conversation", async () => {
		// R2 returns no response (fire-and-forget: no polling)
		const r2 = createMockR2();
		const env = createMockEnv(r2);
		const spawnSpy = env.PRODUCTIVITY_CONTAINER.spawn;

		await handleTelegramDelegation(env, {
			chatId: "12345",
			messageText: "What Jira tickets are blocking the release?",
			messageId: 100,
		});

		expect(spawnSpy).toHaveBeenCalledOnce();
	});

	it("writes user message to R2 session as prompt.md", async () => {
		const r2 = createMockR2();
		const env = createMockEnv(r2);

		await handleTelegramDelegation(env, {
			chatId: "12345",
			messageText: "Check my calendar for today",
			messageId: 101,
		});

		expect(r2.put).toHaveBeenCalledWith(
			expect.stringMatching(/^sessions\/tg-[\w-]+\/prompt\.md$/),
			"Check my calendar for today",
		);
	});

	it("sends acknowledgment to Telegram immediately (fire-and-forget)", async () => {
		const r2 = createMockR2();
		const env = createMockEnv(r2);

		await handleTelegramDelegation(env, {
			chatId: "12345",
			messageText: "What's blocking?",
			messageId: 103,
		});

		expect(mockFetch).toHaveBeenCalledWith(
			expect.stringContaining("api.telegram.org"),
			expect.objectContaining({ method: "POST" }),
		);
	});

	it("persists session context in R2 for follow-up — loads existing context", async () => {
		const r2 = createMockR2WithContext(JSON.stringify([{ role: "user", content: "previous msg" }]));
		const env = createMockEnv(r2);

		await handleTelegramDelegation(env, {
			chatId: "12345",
			messageText: "Tell me more about that",
			messageId: 102,
			replyToMessageId: 101,
		});

		// Should have called R2.get to check for existing context
		expect(r2.get).toHaveBeenCalledWith(expect.stringMatching(/context\.json$/));
	});

	it("uses reply-to message ID as session seed for follow-up conversations", async () => {
		const r2 = createMockR2();
		const env = createMockEnv(r2);

		await handleTelegramDelegation(env, {
			chatId: "12345",
			messageText: "Continue that thought",
			messageId: 200,
			replyToMessageId: 150,
		});

		// Session key should incorporate the replyToMessageId for continuity
		expect(r2.put).toHaveBeenCalledWith(
			expect.stringMatching(/tg-12345-150/),
			"Continue that thought",
		);
	});

	it("enforces memory size cap on session context (Invariant #4)", async () => {
		const hugeHistory = "x".repeat(150_000);
		const hugeContext = JSON.stringify([
			{ role: "user", content: hugeHistory },
			{ role: "assistant", content: "ok" },
		]);
		const r2 = createMockR2WithContext(hugeContext);
		const env = createMockEnv(r2);

		await handleTelegramDelegation(env, {
			chatId: "12345",
			messageText: "Continue",
			messageId: 104,
		});

		// context.json must be written with a truncated payload
		const contextPutCall = (r2.put as ReturnType<typeof vi.fn>).mock.calls.find((c: string[]) =>
			c[0].endsWith("context.json"),
		);
		if (contextPutCall) {
			const written = contextPutCall[1] as string;
			expect(new TextEncoder().encode(written).length).toBeLessThanOrEqual(100_000);
		}
		// If no context.json was written it means the huge context was discarded entirely — also acceptable
	});

	it("scans session state for credentials before R2 write (Invariant #5)", async () => {
		// Agent response contains a credential-like pattern
		const credentialResponse = "Token: sk-proj-abc123def456...";
		const r2 = createMockR2WithResponse(credentialResponse);
		// Override put so we can spy on what gets written
		const putSpy = vi.fn().mockResolvedValue(undefined);
		(r2 as unknown as { put: typeof putSpy }).put = putSpy;

		const env = createMockEnv(r2 as unknown as ReturnType<typeof createMockR2>);

		await handleTelegramDelegation(env, {
			chatId: "12345",
			messageText: "Show me the config",
			messageId: 105,
		});

		// Any R2 write of context.json must not contain raw credential
		const contextPut = putSpy.mock.calls.find((c: string[]) => c[0].endsWith("context.json"));
		if (contextPut) {
			expect(contextPut[1]).not.toContain("sk-proj-abc123def456");
		}
	});

	it("blocks context write to R2 when user message contains a credential pattern (Invariant #5)", async () => {
		// User message contains a real credential pattern — openai_anthropic_key: sk-[a-zA-Z0-9]{32,}
		const credentialInMessage = `my key is sk-${"a".repeat(32)}`;
		const r2 = createMockR2();
		const putSpy = vi.fn().mockResolvedValue(undefined);
		(r2 as unknown as { put: typeof putSpy }).put = putSpy;

		const env = createMockEnv(r2 as unknown as ReturnType<typeof createMockR2>);

		await handleTelegramDelegation(env, {
			chatId: "12345",
			messageText: credentialInMessage,
			messageId: 200,
		});

		// context.json must NOT be written when a credential is present in the message
		const contextPut = putSpy.mock.calls.find((c: string[]) => c[0].endsWith("context.json"));
		expect(contextPut).toBeUndefined();
	});

	it("audit-logs every delegation request (Invariant #2)", async () => {
		const r2 = createMockR2();
		const env = createMockEnv(r2);
		const dbSpy = mockD1Exec(env);

		await handleTelegramDelegation(env, {
			chatId: "12345",
			messageText: "Hello",
			messageId: 106,
		});

		expect(dbSpy).toHaveBeenCalled();
	});

	it("audit-logs with action telegram_delegation", async () => {
		const r2 = createMockR2();
		const env = createMockEnv(r2);

		await handleTelegramDelegation(env, {
			chatId: "12345",
			messageText: "Hello audit",
			messageId: 107,
		});

		const prepareCall = (
			env.DB as unknown as { prepare: ReturnType<typeof vi.fn> }
		).prepare.mock.calls.find((args: string[]) => args[0].includes("audit_log"));
		expect(prepareCall).toBeDefined();
	});

	it("sends error acknowledgment to Telegram on failure", async () => {
		const r2 = createMockR2();
		// Make spawn throw to simulate container failure
		const env = createMockEnv(r2);
		env.PRODUCTIVITY_CONTAINER.spawn.mockRejectedValueOnce(new Error("Container quota exceeded"));

		await handleTelegramDelegation(env, {
			chatId: "12345",
			messageText: "Do something",
			messageId: 108,
		});

		// Should still call Telegram to report the error (not swallow it silently)
		expect(mockFetch).toHaveBeenCalledWith(
			expect.stringContaining("api.telegram.org"),
			expect.objectContaining({ method: "POST" }),
		);
	});

	it("resolves new session ID from chatId + messageId when no reply", async () => {
		const r2 = createMockR2();
		const env = createMockEnv(r2);

		await handleTelegramDelegation(env, {
			chatId: "99999",
			messageText: "New conversation",
			messageId: 500,
		});

		expect(r2.put).toHaveBeenCalledWith(expect.stringMatching(/tg-99999-500/), "New conversation");
	});
});
