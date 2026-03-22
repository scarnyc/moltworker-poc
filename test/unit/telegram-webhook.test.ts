import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { handleTelegramWebhook } from "../../src/handlers/telegram-webhook";
import type { Env } from "../../src/types";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

const WEBHOOK_SECRET = "test-webhook-secret";

function makeDb(firstResult: Record<string, unknown> | null = null) {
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

function createTestApp(db: ReturnType<typeof makeDb>, chatId = "12345") {
	const app = new Hono<{ Bindings: Env }>();
	app.post("/api/telegram/webhook", handleTelegramWebhook);

	const mockEnv = {
		DB: db,
		TELEGRAM_BOT_TOKEN: "123456:ABC-DEF-test",
		TELEGRAM_CHAT_ID: chatId,
		TELEGRAM_WEBHOOK_SECRET: WEBHOOK_SECRET,
	} as unknown as Env;

	return { app, mockEnv };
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
		// Default: answerCallbackQuery succeeds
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

	it("rejects callback from unauthorized user", async () => {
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

		expect(res.status).toBe(403);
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
});
