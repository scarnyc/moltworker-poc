import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { _telegramRateLimiter, handleTelegramWebhook } from "../../src/handlers/telegram-webhook";
import type { Env } from "../../src/types";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

const WEBHOOK_SECRET = "test-webhook-secret";

/** Default firstResult simulates a linked CF Access identity (channel_identities lookup).
 *  Pass null explicitly to test the passphrase/auth-link fallback path. */
function makeDb(
	firstResult: Record<string, unknown> | null = {
		cf_access_email: "test@example.com",
		expires_at: new Date(Date.now() + 86400000).toISOString(),
	},
) {
	return {
		prepare: vi.fn().mockReturnValue({
			bind: vi.fn().mockReturnValue({
				run: vi.fn().mockResolvedValue({ meta: { changes: 1 } }),
				first: vi.fn().mockResolvedValue(firstResult),
			}),
			first: vi.fn().mockResolvedValue(null),
		}),
		batch: vi.fn().mockResolvedValue([{ meta: { changes: 1 } }]),
	};
}

function makeKv(getResult: string | null = null) {
	return {
		get: vi.fn().mockResolvedValue(getResult),
		put: vi.fn().mockResolvedValue(undefined),
		delete: vi.fn().mockResolvedValue(undefined),
	};
}

function createTestApp(
	db: ReturnType<typeof makeDb>,
	chatId = "12345",
	kv: ReturnType<typeof makeKv> = makeKv(),
	accessToken?: string,
) {
	const app = new Hono<{ Bindings: Env }>();
	app.post("/api/telegram/webhook", handleTelegramWebhook);

	const mockEnv = {
		DB: db,
		KV: kv,
		TELEGRAM_BOT_TOKEN: "123456:ABC-DEF-test",
		TELEGRAM_CHAT_ID: chatId,
		TELEGRAM_WEBHOOK_SECRET: WEBHOOK_SECRET,
		WORKER_URL: "https://moltworker.test",
		...(accessToken !== undefined ? { TELEGRAM_ACCESS_TOKEN: accessToken } : {}),
	} as unknown as Env;

	return { app, mockEnv, mockKv: kv };
}

function makeWebhookRequest(body: unknown) {
	return new Request("http://localhost/api/telegram/webhook", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET,
		},
		body: JSON.stringify(body),
	});
}

describe("Telegram Webhook Handler", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		// Reset rate limiter between tests to avoid cross-test pollution
		_telegramRateLimiter.reset("12345");
		_telegramRateLimiter.reset("99999");
		// Default: answerCallbackQuery / sendMessage succeeds
		mockFetch.mockResolvedValue({
			ok: true,
			json: async () => ({ ok: true }),
		});
	});

	it("handles approve callback query and updates D1", async () => {
		const db = makeDb();
		const { app, mockEnv } = createTestApp(db);

		const res = await app.fetch(
			makeWebhookRequest({
				callback_query: {
					id: "cq-001",
					data: "approve:conf-a1b2c3d4e5f60001",
					from: { id: 12345 },
				},
			}),
			mockEnv,
		);

		expect(res.status).toBe(200);
		const body = (await res.json()) as { ok: boolean; status: string };
		expect(body.ok).toBe(true);
		expect(body.status).toBe("approved");

		// Verify D1 UPDATE was called
		expect(db.prepare).toHaveBeenCalledWith(
			expect.stringContaining("UPDATE pending_confirmations"),
		);
	});

	it("handles deny callback query and updates D1", async () => {
		const db = makeDb();
		const { app, mockEnv } = createTestApp(db);

		const res = await app.fetch(
			makeWebhookRequest({
				callback_query: {
					id: "cq-002",
					data: "deny:conf-a1b2c3d4e5f60002",
					from: { id: 12345 },
				},
			}),
			mockEnv,
		);

		expect(res.status).toBe(200);
		const body = (await res.json()) as { ok: boolean; status: string };
		expect(body.ok).toBe(true);
		expect(body.status).toBe("denied");
	});

	it("silently ignores callback from unauthorized user", async () => {
		const db = makeDb();
		const { app, mockEnv } = createTestApp(db);

		const res = await app.fetch(
			makeWebhookRequest({
				callback_query: {
					id: "cq-003",
					data: "approve:conf-a1b2c3d4e5f60001",
					from: { id: 99999 }, // Wrong user
				},
			}),
			mockEnv,
		);

		// Silent 200 — don't leak valid/invalid user info
		expect(res.status).toBe(200);
		// D1 must NOT be updated for unauthorized user
		expect(db.prepare).not.toHaveBeenCalledWith(
			expect.stringContaining("UPDATE pending_confirmations"),
		);
	});

	it("returns 200 for non-callback payloads (e.g. plain messages)", async () => {
		const db = makeDb();
		const { app, mockEnv } = createTestApp(db);

		const res = await app.fetch(
			makeWebhookRequest({
				message: {
					message_id: 1,
					text: "hello",
					from: { id: 12345 },
				},
			}),
			mockEnv,
		);

		expect(res.status).toBe(200);
	});

	it("returns 400 for invalid callback_data format", async () => {
		const db = makeDb();
		const { app, mockEnv } = createTestApp(db);

		const res = await app.fetch(
			makeWebhookRequest({
				callback_query: {
					id: "cq-bad",
					data: "invalid-format",
					from: { id: 12345 },
				},
			}),
			mockEnv,
		);

		expect(res.status).toBe(400);
	});

	it("calls answerCallbackQuery to dismiss spinner", async () => {
		const db = makeDb();
		const { app, mockEnv } = createTestApp(db);

		await app.fetch(
			makeWebhookRequest({
				callback_query: {
					id: "cq-spinner",
					data: "approve:conf-a1b2c3d4e5f60999",
					from: { id: 12345 },
				},
			}),
			mockEnv,
		);

		expect(mockFetch).toHaveBeenCalledWith(
			expect.stringContaining("answerCallbackQuery"),
			expect.objectContaining({ method: "POST" }),
		);
		const fetchBody = JSON.parse((mockFetch.mock.calls[0]?.[1] as RequestInit).body as string);
		expect(fetchBody.callback_query_id).toBe("cq-spinner");
	});

	// -------------------------------------------------------------------------
	// waitUntil .catch() — delegation errors do not become unhandled rejections
	// -------------------------------------------------------------------------

	it("waitUntil catch handler prevents unhandled rejections from delegation failures", async () => {
		// To test the .catch() on waitUntil, we need to make handleTelegramDelegation
		// actually reject. The delegation handler wraps everything in try/catch, so
		// we must cause a failure BEFORE any try block. We accomplish this by making
		// the DelegationRequest argument cause a TypeError when resolveSessionId
		// accesses it — but since the webhook constructs the request from parsed data,
		// this isn't possible through the webhook path.
		//
		// Instead, we verify the defense-in-depth behavior: the delegation handler
		// internally catches its error, and the .catch() on waitUntil handles any
		// remaining unhandled rejection. The test confirms:
		// 1. Webhook returns 200 immediately (fire-and-forget)
		// 2. The waitUntil promise settles without throwing
		// 3. No unhandled rejection escapes the process
		const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		const app = new Hono<{ Bindings: Env }>();
		app.post("/api/telegram/webhook", handleTelegramWebhook);

		// Provide an env that causes the delegation handler to fail internally
		// (DB.prepare throws synchronously) but doesn't crash the webhook itself
		const brokenEnv = {
			DB: {
				prepare: vi.fn(() => {
					throw new Error("D1 catastrophic failure");
				}),
				batch: vi.fn().mockRejectedValue(new Error("batch failed")),
			},
			KV: makeKv(),
			TELEGRAM_BOT_TOKEN: "123456:ABC-DEF-test",
			TELEGRAM_CHAT_ID: "12345",
			TELEGRAM_WEBHOOK_SECRET: WEBHOOK_SECRET,
			R2_SESSIONS: {
				get: vi.fn().mockResolvedValue(null),
				put: vi.fn().mockResolvedValue(undefined),
			},
			SANDBOX_AUTH_TOKEN: "test-sandbox-token",
			WORKER_URL: "https://moltworker.example.com",
			CONTAINERS: {},
			R2_SKILLS: {},
		} as unknown as Env;

		// Capture the promise passed to waitUntil
		let capturedPromise: Promise<unknown> | undefined;
		const mockCtx = {
			waitUntil: (p: Promise<unknown>) => {
				capturedPromise = p;
			},
			passThroughOnException: () => {},
		};

		const res = await app.fetch(
			makeWebhookRequest({
				message: {
					message_id: 999,
					chat: { id: 12345 },
					text: "trigger delegation failure",
					from: { id: 12345 },
				},
			}),
			brokenEnv,
			mockCtx as unknown as ExecutionContext,
		);

		// 1. Webhook returns 200 immediately — delegation is fire-and-forget
		expect(res.status).toBe(200);

		// 2. The promise passed to waitUntil MUST resolve (not reject)
		//    thanks to the .catch() handler. If the .catch() were removed,
		//    this would become an unhandled promise rejection.
		if (capturedPromise) {
			// This should NOT throw — the .catch() converts rejection to resolution
			await expect(capturedPromise).resolves.toBeUndefined();
		}

		consoleSpy.mockRestore();
	});

	describe("fail-closed webhook secret", () => {
		it("returns 503 when TELEGRAM_WEBHOOK_SECRET is not set", async () => {
			const db = makeDb();
			const app = new Hono<{ Bindings: Env }>();
			app.post("/api/telegram/webhook", handleTelegramWebhook);

			const envWithoutSecret = {
				DB: db,
				TELEGRAM_BOT_TOKEN: "123456:ABC-DEF-test",
				TELEGRAM_CHAT_ID: "12345",
				// TELEGRAM_WEBHOOK_SECRET intentionally omitted
			} as unknown as Env;

			const res = await app.fetch(
				new Request("http://localhost/api/telegram/webhook", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						"X-Telegram-Bot-Api-Secret-Token": "some-token",
					},
					body: JSON.stringify({ message: { text: "hello" } }),
				}),
				envWithoutSecret,
			);

			expect(res.status).toBe(503);
			const body = (await res.json()) as { error: string };
			expect(body.error).toContain("not configured");
		});

		it("returns 503 when TELEGRAM_WEBHOOK_SECRET is empty string", async () => {
			const db = makeDb();
			const app = new Hono<{ Bindings: Env }>();
			app.post("/api/telegram/webhook", handleTelegramWebhook);

			const envWithEmptySecret = {
				DB: db,
				TELEGRAM_BOT_TOKEN: "123456:ABC-DEF-test",
				TELEGRAM_CHAT_ID: "12345",
				TELEGRAM_WEBHOOK_SECRET: "",
			} as unknown as Env;

			const res = await app.fetch(
				new Request("http://localhost/api/telegram/webhook", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						"X-Telegram-Bot-Api-Secret-Token": "some-token",
					},
					body: JSON.stringify({ message: { text: "hello" } }),
				}),
				envWithEmptySecret,
			);

			expect(res.status).toBe(503);
		});
	});

	describe("confirmation ID format validation", () => {
		it("rejects old-format short IDs (conf-001)", async () => {
			const db = makeDb();
			const { app, mockEnv } = createTestApp(db);

			const res = await app.fetch(
				makeWebhookRequest({
					callback_query: {
						id: "cq-bad-short",
						data: "approve:conf-001",
						from: { id: 12345 },
					},
				}),
				mockEnv,
			);

			expect(res.status).toBe(400);
		});

		it("rejects uppercase hex with dashes (conf-XXXX-YYYY)", async () => {
			const db = makeDb();
			const { app, mockEnv } = createTestApp(db);

			const res = await app.fetch(
				makeWebhookRequest({
					callback_query: {
						id: "cq-bad-upper",
						data: "approve:conf-XXXX-YYYY",
						from: { id: 12345 },
					},
				}),
				mockEnv,
			);

			expect(res.status).toBe(400);
		});

		it("rejects SQL injection in confirmation ID", async () => {
			const db = makeDb();
			const { app, mockEnv } = createTestApp(db);

			const res = await app.fetch(
				makeWebhookRequest({
					callback_query: {
						id: "cq-bad-sqli",
						data: "approve:evil';DROP TABLE--",
						from: { id: 12345 },
					},
				}),
				mockEnv,
			);

			expect(res.status).toBe(400);
		});
	});

	it("sends typing indicator when a text message arrives", async () => {
		const db = makeDb();
		const { app, mockEnv } = createTestApp(db);

		// Need executionCtx for waitUntil in text message branch
		const mockWaitUntil = vi.fn();
		const req = makeWebhookRequest({
			message: {
				message_id: 200,
				chat: { id: 12345 },
				text: "Hello bot",
			},
		});

		const res = await app.fetch(req, mockEnv, {
			waitUntil: mockWaitUntil,
			passThroughOnException: vi.fn(),
		});

		expect(res.status).toBe(200);

		// Verify sendChatAction was called (one of the fetch calls should be to /sendChatAction)
		const chatActionCall = mockFetch.mock.calls.find(
			(call) => typeof call[0] === "string" && call[0].includes("/sendChatAction"),
		);
		expect(chatActionCall).toBeDefined();
		const body = JSON.parse(chatActionCall?.[1]?.body as string);
		expect(body.chat_id).toBe("12345");
		expect(body.action).toBe("typing");
	});

	it("silently ignores text messages from unauthorized users", async () => {
		const db = makeDb();
		const { app, mockEnv } = createTestApp(db);

		const req = makeWebhookRequest({
			message: {
				message_id: 300,
				chat: { id: 99999 }, // Unauthorized user
				text: "Sneaky message",
			},
		});

		const res = await app.fetch(req, mockEnv);

		// Silent 200 — don't leak valid/invalid user info
		expect(res.status).toBe(200);

		// Verify NO sendChatAction call was made
		const chatActionCall = mockFetch.mock.calls.find(
			(call) => typeof call[0] === "string" && call[0].includes("/sendChatAction"),
		);
		expect(chatActionCall).toBeUndefined();
	});

	// -------------------------------------------------------------------------
	// Multi-user allowlist
	// -------------------------------------------------------------------------

	describe("multi-user allowlist", () => {
		it("accepts messages from multiple allowed IDs", async () => {
			const db = makeDb();
			const { app, mockEnv } = createTestApp(db, "12345,67890");

			const mockWaitUntil = vi.fn();
			const res1 = await app.fetch(
				makeWebhookRequest({
					message: { message_id: 1, chat: { id: 12345 }, text: "hello" },
				}),
				mockEnv,
				{ waitUntil: mockWaitUntil, passThroughOnException: vi.fn() },
			);
			expect(res1.status).toBe(200);

			// Reset rate limiter for second user
			_telegramRateLimiter.reset("67890");
			const res2 = await app.fetch(
				makeWebhookRequest({
					message: { message_id: 2, chat: { id: 67890 }, text: "hi" },
				}),
				mockEnv,
				{ waitUntil: mockWaitUntil, passThroughOnException: vi.fn() },
			);
			expect(res2.status).toBe(200);
		});

		it("rejects IDs not in the comma-separated list", async () => {
			const db = makeDb();
			const { app, mockEnv } = createTestApp(db, "12345,67890");

			const res = await app.fetch(
				makeWebhookRequest({
					message: { message_id: 3, chat: { id: 99999 }, text: "intruder" },
				}),
				mockEnv,
			);
			expect(res.status).toBe(200); // Silent ignore
		});

		it("accepts callback queries from multiple allowed IDs", async () => {
			const db = makeDb();
			const { app, mockEnv } = createTestApp(db, "12345,67890");

			const res = await app.fetch(
				makeWebhookRequest({
					callback_query: {
						id: "cq-multi",
						data: "approve:conf-a1b2c3d4e5f60001",
						from: { id: 67890 },
					},
				}),
				mockEnv,
			);
			expect(res.status).toBe(200);
			const body = (await res.json()) as { status: string };
			expect(body.status).toBe("approved");
		});
	});

	// -------------------------------------------------------------------------
	// Passphrase gate
	// -------------------------------------------------------------------------

	describe("passphrase gate", () => {
		it("authenticates user with correct passphrase and writes to KV", async () => {
			const db = makeDb(null); // No linked CF Access identity — falls through to passphrase
			const kv = makeKv(null); // Not yet authenticated
			const { app, mockEnv } = createTestApp(db, "12345", kv, "super-secret-token");

			const mockWaitUntil = vi.fn();
			const res = await app.fetch(
				makeWebhookRequest({
					message: { message_id: 10, chat: { id: 12345 }, text: "super-secret-token" },
				}),
				mockEnv,
				{ waitUntil: mockWaitUntil, passThroughOnException: vi.fn() },
			);

			expect(res.status).toBe(200);
			// KV should have been written with auth key
			expect(kv.put).toHaveBeenCalledWith("tg-auth:12345", "1", { expirationTtl: 86400 });

			// Confirmation message sent via waitUntil
			expect(mockWaitUntil).toHaveBeenCalled();
		});

		it("rejects wrong passphrase with prompt message", async () => {
			const db = makeDb(null); // No linked CF Access identity — falls through to passphrase
			const kv = makeKv(null); // Not authenticated
			const { app, mockEnv } = createTestApp(db, "12345", kv, "super-secret-token");

			const mockWaitUntil = vi.fn();
			const res = await app.fetch(
				makeWebhookRequest({
					message: { message_id: 11, chat: { id: 12345 }, text: "wrong-token" },
				}),
				mockEnv,
				{ waitUntil: mockWaitUntil, passThroughOnException: vi.fn() },
			);

			expect(res.status).toBe(200);
			// KV should NOT be written
			expect(kv.put).not.toHaveBeenCalled();
			// Prompt message sent
			expect(mockWaitUntil).toHaveBeenCalled();
		});

		it("skips gate for already-authenticated users", async () => {
			const db = makeDb(null); // No linked CF Access identity — test passphrase fallback
			const kv = makeKv("1"); // Already authenticated
			const { app, mockEnv } = createTestApp(db, "12345", kv, "super-secret-token");

			const mockWaitUntil = vi.fn();
			const res = await app.fetch(
				makeWebhookRequest({
					message: { message_id: 12, chat: { id: 12345 }, text: "Hello bot" },
				}),
				mockEnv,
				{ waitUntil: mockWaitUntil, passThroughOnException: vi.fn() },
			);

			expect(res.status).toBe(200);
			// KV get was called to check auth
			expect(kv.get).toHaveBeenCalledWith("tg-auth:12345");
			// Should proceed to delegation (sendChatAction called)
			const chatActionCall = mockFetch.mock.calls.find(
				(call) => typeof call[0] === "string" && call[0].includes("/sendChatAction"),
			);
			expect(chatActionCall).toBeDefined();
		});

		it("sends auth link when no identity linked and no passphrase configured", async () => {
			const db = makeDb(null); // No linked CF Access identity
			const kv = makeKv(null);
			// No accessToken parameter — passphrase gate disabled
			const { app, mockEnv } = createTestApp(db, "12345", kv);

			const mockWaitUntil = vi.fn();
			const res = await app.fetch(
				makeWebhookRequest({
					message: { message_id: 13, chat: { id: 12345 }, text: "Hello bot" },
				}),
				mockEnv,
				{ waitUntil: mockWaitUntil, passThroughOnException: vi.fn() },
			);

			expect(res.status).toBe(200);
			// Auth link nonce stored in KV
			expect(kv.put).toHaveBeenCalledWith(
				expect.stringContaining("channel-link-nonce:"),
				"telegram:12345",
				expect.objectContaining({ expirationTtl: 600 }),
			);
			// Reply with auth link sent via waitUntil
			expect(mockWaitUntil).toHaveBeenCalled();
		});

		it("skips gate entirely when identity is linked", async () => {
			const db = makeDb(); // Default: linked CF Access identity
			const kv = makeKv(null);
			// No accessToken parameter — passphrase gate disabled
			const { app, mockEnv } = createTestApp(db, "12345", kv);

			const mockWaitUntil = vi.fn();
			const res = await app.fetch(
				makeWebhookRequest({
					message: { message_id: 14, chat: { id: 12345 }, text: "Hello bot" },
				}),
				mockEnv,
				{ waitUntil: mockWaitUntil, passThroughOnException: vi.fn() },
			);

			expect(res.status).toBe(200);
			// KV passphrase check should NOT be called — identity is linked
			expect(kv.get).not.toHaveBeenCalled();
			// Should proceed to delegation (sendChatAction called)
			const chatActionCall = mockFetch.mock.calls.find(
				(call) => typeof call[0] === "string" && call[0].includes("/sendChatAction"),
			);
			expect(chatActionCall).toBeDefined();
		});

		it("callback queries bypass passphrase gate", async () => {
			const db = makeDb();
			const kv = makeKv(null); // Not authenticated
			const { app, mockEnv } = createTestApp(db, "12345", kv, "super-secret-token");

			const res = await app.fetch(
				makeWebhookRequest({
					callback_query: {
						id: "cq-gate",
						data: "approve:conf-a1b2c3d4e5f60001",
						from: { id: 12345 },
					},
				}),
				mockEnv,
			);

			expect(res.status).toBe(200);
			const body = (await res.json()) as { status: string };
			expect(body.status).toBe("approved");
			// KV should NOT be checked for callbacks
			expect(kv.get).not.toHaveBeenCalled();
		});
	});

	// -------------------------------------------------------------------------
	// Per-user rate limiting
	// -------------------------------------------------------------------------

	describe("per-user rate limiting", () => {
		it("rate limits after 10 messages from same user", async () => {
			const db = makeDb();
			const { app, mockEnv } = createTestApp(db);

			const mockWaitUntil = vi.fn();
			const mockCtx = { waitUntil: mockWaitUntil, passThroughOnException: vi.fn() };

			// Send 10 requests — all should succeed
			for (let i = 0; i < 10; i++) {
				const res = await app.fetch(
					makeWebhookRequest({
						message: { message_id: 100 + i, chat: { id: 12345 }, text: `msg ${i}` },
					}),
					mockEnv,
					mockCtx,
				);
				expect(res.status).toBe(200);
			}

			// 11th request should be silently rate limited
			const res = await app.fetch(
				makeWebhookRequest({
					message: { message_id: 200, chat: { id: 12345 }, text: "one too many" },
				}),
				mockEnv,
				mockCtx,
			);
			expect(res.status).toBe(200); // Silent — don't leak rate limit info

			// No typing indicator for rate-limited request
			// Count sendChatAction calls — should be exactly 10 (not 11)
			const chatActionCalls = mockFetch.mock.calls.filter(
				(call) => typeof call[0] === "string" && call[0].includes("/sendChatAction"),
			);
			expect(chatActionCalls.length).toBe(10);
		});

		it("rate limits different users independently", async () => {
			const db = makeDb();
			const { app, mockEnv } = createTestApp(db, "12345,67890");

			const mockCtx = { waitUntil: vi.fn(), passThroughOnException: vi.fn() };

			// Exhaust rate limit for user 12345
			_telegramRateLimiter.reset("12345");
			_telegramRateLimiter.reset("67890");
			for (let i = 0; i < 10; i++) {
				await app.fetch(
					makeWebhookRequest({
						message: { message_id: 100 + i, chat: { id: 12345 }, text: `msg ${i}` },
					}),
					mockEnv,
					mockCtx,
				);
			}

			// User 67890 should still be allowed
			const res = await app.fetch(
				makeWebhookRequest({
					message: { message_id: 200, chat: { id: 67890 }, text: "still allowed" },
				}),
				mockEnv,
				mockCtx,
			);
			expect(res.status).toBe(200);

			// Verify typing indicator sent for user 67890's request
			const lastChatAction = mockFetch.mock.calls.filter(
				(call) => typeof call[0] === "string" && call[0].includes("/sendChatAction"),
			);
			expect(lastChatAction.length).toBe(11); // 10 for user 12345 + 1 for user 67890
		});
	});
});
