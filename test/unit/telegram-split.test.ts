import { describe, expect, it, vi } from "vitest";
import { TELEGRAM_MAX_CHARS, splitAndSend, splitTelegramText } from "../../src/tools/telegram";

// ---------------------------------------------------------------------------
// splitTelegramText — pure splitting logic
// ---------------------------------------------------------------------------

describe("splitTelegramText", () => {
	it("returns empty array for empty string", () => {
		expect(splitTelegramText("")).toEqual([]);
	});

	it("returns empty array for undefined-ish input", () => {
		expect(splitTelegramText("")).toEqual([]);
	});

	it("returns single chunk for text under 4096 chars", () => {
		const text = "Hello, world!";
		const chunks = splitTelegramText(text);
		expect(chunks).toHaveLength(1);
		expect(chunks[0]).toBe(text);
	});

	it("returns single chunk for text exactly at 4096 chars", () => {
		const text = "x".repeat(TELEGRAM_MAX_CHARS);
		const chunks = splitTelegramText(text);
		expect(chunks).toHaveLength(1);
		expect(chunks[0]).toBe(text);
	});

	it("splits at paragraph break (\\n\\n) when available", () => {
		// Build text: 3000 chars + \n\n + 3000 chars = 6002 total (over 4096)
		const part1 = "a".repeat(3000);
		const part2 = "b".repeat(3000);
		const text = `${part1}\n\n${part2}`;

		const chunks = splitTelegramText(text);
		expect(chunks).toHaveLength(2);
		expect(chunks[0]).toBe(part1);
		expect(chunks[1]).toBe(part2);
	});

	it("splits at line break (\\n) when no paragraph break available", () => {
		// Build text: 3000 chars + \n + 3000 chars = 6001 total
		const part1 = "a".repeat(3000);
		const part2 = "b".repeat(3000);
		const text = `${part1}\n${part2}`;

		const chunks = splitTelegramText(text);
		expect(chunks).toHaveLength(2);
		expect(chunks[0]).toBe(part1);
		expect(chunks[1]).toBe(part2);
	});

	it("hard-cuts at 4096 when no natural break exists", () => {
		const text = "x".repeat(5000);
		const chunks = splitTelegramText(text);
		expect(chunks).toHaveLength(2);
		expect(chunks[0]).toHaveLength(TELEGRAM_MAX_CHARS);
		expect(chunks[1]).toHaveLength(5000 - TELEGRAM_MAX_CHARS);
	});

	it("caps at 5 messages maximum", () => {
		// 5 * 4096 = 20480; make text longer than that
		const text = "x".repeat(25000);
		const chunks = splitTelegramText(text);
		expect(chunks).toHaveLength(5);
	});

	it("applies truncation suffix on 5th message when capped", () => {
		const text = "x".repeat(25000);
		const chunks = splitTelegramText(text);
		expect(chunks).toHaveLength(5);
		expect(chunks[4]).toContain("[Truncated");
		expect(chunks[4]).toContain("25000 chars total");
		expect(chunks[4]?.length).toBeLessThanOrEqual(TELEGRAM_MAX_CHARS);
	});

	it("every chunk stays within 4096 chars", () => {
		// Large text with mixed breaks
		const lines = Array.from({ length: 100 }, (_, i) => `Line ${i}: ${"z".repeat(80)}`);
		const text = lines.join("\n\n");
		const chunks = splitTelegramText(text);

		for (const chunk of chunks) {
			expect(chunk.length).toBeLessThanOrEqual(TELEGRAM_MAX_CHARS);
		}
	});

	it("preserves content when splitting (no data loss below 5-message cap)", () => {
		const part1 = "a".repeat(3000);
		const part2 = "b".repeat(3000);
		const part3 = "c".repeat(3000);
		const text = `${part1}\n\n${part2}\n\n${part3}`;

		const chunks = splitTelegramText(text);
		const reassembled = chunks.join("\n\n");
		// Content should be preserved (newlines may shift but content present)
		expect(reassembled).toContain(part1);
		expect(reassembled).toContain(part2);
		expect(reassembled).toContain(part3);
	});

	it("trims leading newlines from subsequent chunks", () => {
		const part1 = "a".repeat(3000);
		const part2 = "b".repeat(3000);
		const text = `${part1}\n\n\n\n${part2}`;

		const chunks = splitTelegramText(text);
		expect(chunks).toHaveLength(2);
		// Second chunk should not start with newlines
		expect(chunks[1]?.[0]).toBe("b");
	});

	it("handles custom maxLen parameter", () => {
		const text = "a".repeat(200);
		const chunks = splitTelegramText(text, 100);
		expect(chunks).toHaveLength(2);
		expect(chunks[0]).toHaveLength(100);
		expect(chunks[1]).toHaveLength(100);
	});
});

// ---------------------------------------------------------------------------
// splitAndSend — integration with send function
// ---------------------------------------------------------------------------

describe("splitAndSend", () => {
	const mockEnv = {
		TELEGRAM_BOT_TOKEN: "test-token",
		TELEGRAM_CHAT_ID: "test-chat",
	};

	it("sends single message for short text", async () => {
		const sendFn = vi.fn().mockResolvedValue({ content: '{"ok":true}' });
		const result = await splitAndSend({ text: "Hello!" }, mockEnv, sendFn, 0);

		expect(result.chunks).toBe(1);
		expect(result.results).toHaveLength(1);
		expect(sendFn).toHaveBeenCalledTimes(1);
		expect(sendFn).toHaveBeenCalledWith(expect.objectContaining({ text: "Hello!" }), mockEnv);
	});

	it("returns empty results for empty input", async () => {
		const sendFn = vi.fn().mockResolvedValue({ content: '{"ok":true}' });
		const result = await splitAndSend({ text: "" }, mockEnv, sendFn, 0);

		expect(result.chunks).toBe(0);
		expect(result.results).toHaveLength(0);
		expect(sendFn).not.toHaveBeenCalled();
	});

	it("sends multiple messages for long text", async () => {
		const sendFn = vi.fn().mockResolvedValue({ content: '{"ok":true}' });
		const text = `${"a".repeat(3000)}\n\n${"b".repeat(3000)}`;
		const result = await splitAndSend({ text }, mockEnv, sendFn, 0);

		expect(result.chunks).toBe(2);
		expect(sendFn).toHaveBeenCalledTimes(2);
	});

	it("applies credential filter per chunk", async () => {
		const sendFn = vi.fn().mockResolvedValue({ content: '{"ok":true}' });
		// Embed a fake API key in the text
		const fakeKey = `sk-${"a".repeat(32)}`;
		const text = `Here is the key: ${fakeKey}`;

		await splitAndSend({ text }, mockEnv, sendFn, 0);

		const sentText = sendFn.mock.calls[0][0].text as string;
		expect(sentText).not.toContain(fakeKey);
		expect(sentText).toContain("[REDACTED]");
	});

	it("applies PII scrubbing per chunk", async () => {
		const sendFn = vi.fn().mockResolvedValue({ content: '{"ok":true}' });
		const text = "Call (555) 123-4567 for info.";

		await splitAndSend({ text }, mockEnv, sendFn, 0);

		const sentText = sendFn.mock.calls[0][0].text as string;
		expect(sentText).not.toContain("(555) 123-4567");
		expect(sentText).toContain("[PII_REDACTED]");
	});

	it("applies credential filter independently to each chunk", async () => {
		const sendFn = vi.fn().mockResolvedValue({ content: '{"ok":true}' });
		const fakeKey1 = `sk-${"x".repeat(32)}`;
		const fakeKey2 = `sk-${"y".repeat(32)}`;
		const text = `${"a".repeat(3000)} ${fakeKey1}\n\n${"b".repeat(3000)} ${fakeKey2}`;

		await splitAndSend({ text }, mockEnv, sendFn, 0);

		expect(sendFn).toHaveBeenCalledTimes(2);
		for (const call of sendFn.mock.calls) {
			const sentText = call[0].text as string;
			expect(sentText).not.toContain(fakeKey1);
			expect(sentText).not.toContain(fakeKey2);
		}
	});

	it("delays 200ms between messages by default", async () => {
		const sendFn = vi.fn().mockResolvedValue({ content: '{"ok":true}' });
		const text = `${"a".repeat(3000)}\n\n${"b".repeat(3000)}`;

		const start = Date.now();
		await splitAndSend({ text }, mockEnv, sendFn);
		const elapsed = Date.now() - start;

		// Should have at least ~200ms delay between the 2 messages
		// (allow some tolerance for test execution overhead)
		expect(elapsed).toBeGreaterThanOrEqual(150);
		expect(sendFn).toHaveBeenCalledTimes(2);
	});

	it("skips delay when delayMs is 0", async () => {
		const sendFn = vi.fn().mockResolvedValue({ content: '{"ok":true}' });
		const text = `${"a".repeat(3000)}\n\n${"b".repeat(3000)}`;

		const start = Date.now();
		await splitAndSend({ text }, mockEnv, sendFn, 0);
		const elapsed = Date.now() - start;

		// With zero delay, should complete very fast
		expect(elapsed).toBeLessThan(100);
		expect(sendFn).toHaveBeenCalledTimes(2);
	});

	it("passes env to sendFn for each chunk", async () => {
		const sendFn = vi.fn().mockResolvedValue({ content: '{"ok":true}' });
		const text = `${"a".repeat(3000)}\n\n${"b".repeat(3000)}`;

		await splitAndSend({ text }, mockEnv, sendFn, 0);

		for (const call of sendFn.mock.calls) {
			expect(call[1]).toBe(mockEnv);
		}
	});

	it("propagates sendFn errors", async () => {
		const sendFn = vi.fn().mockRejectedValue(new Error("Telegram API failure"));

		await expect(splitAndSend({ text: "Hello!" }, mockEnv, sendFn, 0)).rejects.toThrow(
			"Telegram API failure",
		);
	});

	it("caps at 5 messages for very long text", async () => {
		const sendFn = vi.fn().mockResolvedValue({ content: '{"ok":true}' });
		const text = "x".repeat(25000);

		const result = await splitAndSend({ text }, mockEnv, sendFn, 0);

		expect(result.chunks).toBe(5);
		expect(sendFn).toHaveBeenCalledTimes(5);
	});
});
