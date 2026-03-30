import { beforeEach, describe, expect, it, vi } from "vitest";
import { createCalendarEvent, sendEmail } from "../../src/tools/google-write";
import type { ActionReceipt } from "../../src/tools/registry";
import { sendTelegramMessage } from "../../src/tools/telegram";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

// --- Google Write env ---
const googleEnv = {
	GOOGLE_CLIENT_ID: "client-id",
	GOOGLE_CLIENT_SECRET: "client-secret",
	GOOGLE_FULL_SCOPE_REFRESH_TOKEN: "refresh-token-full",
};

// --- Telegram env ---
const telegramEnv = {
	TELEGRAM_BOT_TOKEN: "123456:ABC-DEF-test",
	TELEGRAM_CHAT_ID: "99999",
};

/** Mock a successful Google OAuth token refresh (always first fetch call). */
function mockTokenRefresh(): void {
	mockFetch.mockResolvedValueOnce({
		ok: true,
		json: async () => ({
			access_token: "ya29.write-token",
			expires_in: 3600,
			token_type: "Bearer",
		}),
	});
}

describe("Write tool ActionReceipts", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	// -----------------------------------------------------------------------
	// send_email
	// -----------------------------------------------------------------------
	describe("send_email receipt", () => {
		it("returns receipt with message ID on success", async () => {
			mockTokenRefresh();
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ id: "msg-abc123", threadId: "thread-xyz" }),
			});

			const result = await sendEmail.handler(
				{ to: "user@example.com", subject: "Hello", body: "World" },
				googleEnv,
			);

			expect(result.receipt).toBeDefined();
			expect(result.receipt.action).toBe("sent");
			expect(result.receipt.resourceId).toBe("msg-abc123");
			expect(result.receipt.verified).toBe(true);
			expect(result.receipt.verificationNote).toBe("email sent (id: msg-abc123)");
		});

		it("receipt verified = true when message ID is present", async () => {
			mockTokenRefresh();
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ id: "msg-001" }),
			});

			const result = await sendEmail.handler(
				{ to: "a@b.com", subject: "Test", body: "Body" },
				googleEnv,
			);

			expect(result.receipt.verified).toBe(true);
		});

		it("receipt verified = false when message ID is missing", async () => {
			mockTokenRefresh();
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ threadId: "thread-only" }),
			});

			const result = await sendEmail.handler(
				{ to: "a@b.com", subject: "Test", body: "Body" },
				googleEnv,
			);

			expect(result.receipt.verified).toBe(false);
			expect(result.receipt.resourceId).toBeUndefined();
			expect(result.receipt.verificationNote).toBe("sent but message ID not returned");
		});

		it("still returns content field (backward compat)", async () => {
			mockTokenRefresh();
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ id: "msg-999", threadId: "t-111" }),
			});

			const result = await sendEmail.handler(
				{ to: "test@test.com", subject: "Sub", body: "Bod" },
				googleEnv,
			);

			expect(result.content).toBeDefined();
			const parsed = JSON.parse(result.content);
			expect(parsed.id).toBe("msg-999");
			expect(parsed.threadId).toBe("t-111");
		});
	});

	// -----------------------------------------------------------------------
	// create_calendar_event
	// -----------------------------------------------------------------------
	describe("create_calendar_event receipt", () => {
		const eventArgs = {
			summary: "Team Meeting",
			startTime: "2026-03-30T10:00:00Z",
			endTime: "2026-03-30T11:00:00Z",
		};

		it("returns receipt with event ID and htmlLink on success", async () => {
			mockTokenRefresh();
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({
					id: "event-abc",
					htmlLink: "https://calendar.google.com/event?eid=event-abc",
					status: "confirmed",
				}),
			});

			const result = await createCalendarEvent.handler(eventArgs, googleEnv);

			expect(result.receipt).toBeDefined();
			expect(result.receipt.action).toBe("created");
			expect(result.receipt.resourceId).toBe("event-abc");
			expect(result.receipt.resourceUrl).toBe("https://calendar.google.com/event?eid=event-abc");
			expect(result.receipt.verified).toBe(true);
			expect(result.receipt.verificationNote).toBe("calendar event created");
		});

		it("receipt verified = false when event ID is missing", async () => {
			mockTokenRefresh();
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ status: "confirmed" }),
			});

			const result = await createCalendarEvent.handler(eventArgs, googleEnv);

			expect(result.receipt.verified).toBe(false);
			expect(result.receipt.resourceId).toBeUndefined();
			expect(result.receipt.resourceUrl).toBeUndefined();
			expect(result.receipt.verificationNote).toBe("created but event ID not returned");
		});

		it("receipt includes resourceUrl only when htmlLink present", async () => {
			mockTokenRefresh();
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ id: "event-no-link" }),
			});

			const result = await createCalendarEvent.handler(eventArgs, googleEnv);

			expect(result.receipt.resourceId).toBe("event-no-link");
			expect(result.receipt.resourceUrl).toBeUndefined();
			expect(result.receipt.verified).toBe(true);
		});

		it("still returns content field (backward compat)", async () => {
			mockTokenRefresh();
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({
					id: "event-789",
					htmlLink: "https://...",
					status: "confirmed",
				}),
			});

			const result = await createCalendarEvent.handler(eventArgs, googleEnv);

			expect(result.content).toBeDefined();
			const parsed = JSON.parse(result.content);
			expect(parsed.id).toBe("event-789");
			expect(parsed.status).toBe("confirmed");
		});
	});

	// -----------------------------------------------------------------------
	// send_telegram_message
	// -----------------------------------------------------------------------
	describe("send_telegram_message receipt", () => {
		it("returns receipt with message_id on success", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({
					ok: true,
					result: { message_id: 42, chat: { id: 99999 } },
				}),
			});

			const result = await sendTelegramMessage.handler({ text: "Hello from agent" }, telegramEnv);

			expect(result.receipt).toBeDefined();
			expect(result.receipt.action).toBe("sent");
			expect(result.receipt.resourceId).toBe("42");
			expect(result.receipt.verified).toBe(true);
			expect(result.receipt.verificationNote).toBe("telegram message 42 sent");
		});

		it("receipt verified = false when result.message_id is missing", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ ok: true }),
			});

			const result = await sendTelegramMessage.handler({ text: "No result field" }, telegramEnv);

			expect(result.receipt.verified).toBe(false);
			expect(result.receipt.resourceId).toBeUndefined();
			expect(result.receipt.verificationNote).toBe("sent but message_id not returned");
		});

		it("receipt verified = false when message_id is not a number", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({
					ok: true,
					result: { message_id: "not-a-number" },
				}),
			});

			const result = await sendTelegramMessage.handler(
				{ text: "Bad message_id type" },
				telegramEnv,
			);

			expect(result.receipt.verified).toBe(false);
			expect(result.receipt.resourceId).toBeUndefined();
		});

		it("still returns content field (backward compat)", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({
					ok: true,
					result: { message_id: 100, chat: { id: 99999 } },
				}),
			});

			const result = await sendTelegramMessage.handler({ text: "Check content" }, telegramEnv);

			expect(result.content).toBeDefined();
			const parsed = JSON.parse(result.content);
			expect(parsed.ok).toBe(true);
			expect(parsed.result.message_id).toBe(100);
		});
	});

	// -----------------------------------------------------------------------
	// Cross-cutting: receipt conforms to ActionReceipt shape
	// -----------------------------------------------------------------------
	describe("receipt type conformance", () => {
		it("all receipts have required action and verified fields", async () => {
			// send_email
			mockTokenRefresh();
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ id: "msg-x" }),
			});
			const emailResult = await sendEmail.handler(
				{ to: "a@b.com", subject: "S", body: "B" },
				googleEnv,
			);
			const emailReceipt: ActionReceipt = emailResult.receipt;
			expect(typeof emailReceipt.action).toBe("string");
			expect(typeof emailReceipt.verified).toBe("boolean");

			// create_calendar_event
			mockTokenRefresh();
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ id: "evt-x" }),
			});
			const calResult = await createCalendarEvent.handler(
				{
					summary: "S",
					startTime: "2026-03-30T10:00:00Z",
					endTime: "2026-03-30T11:00:00Z",
				},
				googleEnv,
			);
			const calReceipt: ActionReceipt = calResult.receipt;
			expect(typeof calReceipt.action).toBe("string");
			expect(typeof calReceipt.verified).toBe("boolean");

			// send_telegram_message
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ ok: true, result: { message_id: 7 } }),
			});
			const tgResult = await sendTelegramMessage.handler({ text: "T" }, telegramEnv);
			const tgReceipt: ActionReceipt = tgResult.receipt;
			expect(typeof tgReceipt.action).toBe("string");
			expect(typeof tgReceipt.verified).toBe("boolean");
		});
	});
});
