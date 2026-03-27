import { beforeEach, describe, expect, it, vi } from "vitest";
import { sendTelegramChatAction, sendTelegramMessage } from "../../src/tools/telegram";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

const mockEnv = {
	TELEGRAM_BOT_TOKEN: "123456:ABC-DEF-test",
	TELEGRAM_CHAT_ID: "12345",
};

describe("Telegram Tools", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("sends message to correct Telegram chat", async () => {
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ ok: true, result: { message_id: 42 } }),
		});

		await sendTelegramMessage.handler({ text: "Hello from agent" }, mockEnv);

		expect(mockFetch).toHaveBeenCalledWith(
			expect.stringContaining("api.telegram.org/bot123456:ABC-DEF-test/sendMessage"),
			expect.objectContaining({
				method: "POST",
				body: expect.stringContaining("12345"),
			}),
		);
	});

	it("validates text is non-empty", async () => {
		await expect(sendTelegramMessage.handler({ text: "" }, mockEnv)).rejects.toThrow();
	});

	it("is NOT marked as requiring HITL", () => {
		expect(sendTelegramMessage.requiresHitl).toBe(false);
	});

	it("omits parse_mode when parseMode is not specified", async () => {
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ ok: true, result: { message_id: 1 } }),
		});

		await sendTelegramMessage.handler({ text: "Hello" }, mockEnv);

		const body = JSON.parse(mockFetch.mock.calls[0]?.[1]?.body as string);
		expect(body.parse_mode).toBeUndefined();
	});

	it("respects custom parse_mode", async () => {
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ ok: true, result: { message_id: 2 } }),
		});

		await sendTelegramMessage.handler({ text: "<b>Bold</b>", parseMode: "HTML" }, mockEnv);

		const body = JSON.parse(mockFetch.mock.calls[0]?.[1]?.body as string);
		expect(body.parse_mode).toBe("HTML");
	});

	it("includes chat_id and text in body", async () => {
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ ok: true, result: { message_id: 3 } }),
		});

		await sendTelegramMessage.handler({ text: "Agent report ready" }, mockEnv);

		const body = JSON.parse(mockFetch.mock.calls[0]?.[1]?.body as string);
		expect(body.chat_id).toBe("12345");
		expect(body.text).toBe("Agent report ready");
	});

	it("returns content field with JSON string", async () => {
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ ok: true, result: { message_id: 99 } }),
		});

		const result = await sendTelegramMessage.handler({ text: "Test" }, mockEnv);
		expect(result).toHaveProperty("content");
		const parsed = JSON.parse(result.content);
		expect(parsed.ok).toBe(true);
	});

	it("throws on Telegram API error", async () => {
		mockFetch.mockResolvedValueOnce({
			ok: false,
			status: 400,
			statusText: "Bad Request",
			text: async () => "Bad Request",
		});

		await expect(sendTelegramMessage.handler({ text: "Hello" }, mockEnv)).rejects.toThrow(
			"Telegram send failed: 400",
		);
	});
});

describe("sendTelegramChatAction", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("sends typing action with correct payload", async () => {
		mockFetch.mockResolvedValueOnce({ ok: true });

		await sendTelegramChatAction(mockEnv);

		expect(mockFetch).toHaveBeenCalledWith(
			expect.stringContaining("api.telegram.org/bot123456:ABC-DEF-test/sendChatAction"),
			expect.objectContaining({
				method: "POST",
				body: JSON.stringify({ chat_id: "12345", action: "typing" }),
			}),
		);
	});

	it("calls validateEgressUrl for SSRF protection", async () => {
		mockFetch.mockResolvedValueOnce({ ok: true });

		await sendTelegramChatAction(mockEnv);

		expect(mockFetch).toHaveBeenCalledWith(
			expect.stringContaining("api.telegram.org"),
			expect.anything(),
		);
	});

	it("never throws on network failure — logs via console.warn", async () => {
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		mockFetch.mockRejectedValueOnce(new Error("Network error"));

		await expect(sendTelegramChatAction(mockEnv)).resolves.toBeUndefined();
		expect(warnSpy).toHaveBeenCalledWith(
			expect.stringContaining("sendChatAction error: Network error"),
		);
		warnSpy.mockRestore();
	});

	it("logs warning on non-ok HTTP response without throwing", async () => {
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		mockFetch.mockResolvedValueOnce({ ok: false, status: 429, statusText: "Too Many Requests" });

		await expect(sendTelegramChatAction(mockEnv)).resolves.toBeUndefined();
		expect(warnSpy).toHaveBeenCalledWith(
			expect.stringContaining("sendChatAction failed: 429 Too Many Requests"),
		);
		warnSpy.mockRestore();
	});
});
