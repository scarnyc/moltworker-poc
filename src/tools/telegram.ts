import { z } from "zod";
import { filterCredentials } from "../security/credential-filter";
import { validateEgressUrl } from "../security/network-policy";
import { scrubPii } from "../security/pii-filter";
import type { Env } from "../types";
import type { ActionReceipt } from "./registry";

export const SendTelegramMessageSchema = z.object({
	text: z.string().min(1, "Message text is required"),
	parseMode: z.enum(["Markdown", "HTML", "MarkdownV2"]).optional(),
});

async function sendTelegramMessageHandler(
	args: z.infer<typeof SendTelegramMessageSchema>,
	env: Pick<Env, "TELEGRAM_BOT_TOKEN" | "TELEGRAM_CHAT_ID">,
): Promise<{ content: string; receipt: ActionReceipt }> {
	const input = SendTelegramMessageSchema.parse(args);
	const botToken = env.TELEGRAM_BOT_TOKEN;
	const chatId = env.TELEGRAM_CHAT_ID;
	const telegramUrl = `https://api.telegram.org/bot${botToken}/sendMessage`;
	validateEgressUrl(telegramUrl);

	const payload: Record<string, string> = {
		chat_id: chatId,
		text: input.text,
	};
	if (input.parseMode) {
		payload.parse_mode = input.parseMode;
	}
	const res = await fetch(telegramUrl, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(payload),
	});

	if (!res.ok) {
		const errBody = await res.text().catch(() => "");
		throw new Error(`Telegram send failed: ${res.status} — ${errBody.slice(0, 300)}`);
	}
	const data = (await res.json()) as Record<string, unknown>;
	const result = data.result as Record<string, unknown> | undefined;
	const messageId = typeof result?.message_id === "number" ? String(result.message_id) : undefined;
	const receipt: ActionReceipt = {
		action: "sent",
		resourceId: messageId,
		verified: !!messageId,
		verificationNote: messageId
			? `telegram message ${messageId} sent`
			: "sent but message_id not returned",
	};
	return { content: JSON.stringify(data), receipt };
}

export const sendTelegramMessage = {
	requiresHitl: false as const,
	handler: sendTelegramMessageHandler,
};

/**
 * Send a chat action (e.g. "typing") indicator to Telegram.
 * Best-effort — never throws. Logs failures via console.warn.
 * Callers do NOT need .catch() — errors are handled internally.
 */
export async function sendTelegramChatAction(
	env: Pick<Env, "TELEGRAM_BOT_TOKEN" | "TELEGRAM_CHAT_ID">,
	action: "typing" = "typing",
): Promise<void> {
	const url = `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendChatAction`;
	validateEgressUrl(url);
	try {
		const res = await fetch(url, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, action }),
		});
		if (!res.ok) {
			console.warn(`[telegram] sendChatAction failed: ${res.status} ${res.statusText}`);
		}
	} catch (err) {
		console.warn(
			`[telegram] sendChatAction error: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
}

// ---------------------------------------------------------------------------
// Multi-message delivery — splits long text into Telegram-safe chunks
// ---------------------------------------------------------------------------

/** Telegram's hard limit per message */
export const TELEGRAM_MAX_CHARS = 4096;

/** Max chunks to avoid flooding the chat */
const MAX_MESSAGES = 5;

/** Delay between sequential sends (ms) — Telegram allows 30 msg/sec per chat */
const INTER_MESSAGE_DELAY_MS = 200;

/**
 * Split `text` at natural boundaries (paragraph, then line, then hard cut)
 * so every chunk fits within `maxLen` characters.
 */
export function splitTelegramText(text: string, maxLen: number = TELEGRAM_MAX_CHARS): string[] {
	if (!text || text.length === 0) return [];
	if (text.length <= maxLen) return [text];

	const chunks: string[] = [];

	let remaining = text;
	while (remaining.length > 0 && chunks.length < MAX_MESSAGES) {
		if (remaining.length <= maxLen) {
			chunks.push(remaining);
			remaining = "";
			break;
		}

		// Last message — apply truncation suffix if we're at the cap
		if (chunks.length === MAX_MESSAGES - 1) {
			const suffix = `\n\n[Truncated — ${text.length} chars total]`;
			chunks.push(remaining.slice(0, maxLen - suffix.length) + suffix);
			remaining = "";
			break;
		}

		// Try paragraph break (\n\n) within the limit
		const slice = remaining.slice(0, maxLen);
		let splitIdx = slice.lastIndexOf("\n\n");

		// Fall back to line break (\n)
		if (splitIdx <= 0) {
			splitIdx = slice.lastIndexOf("\n");
		}

		// Hard cut at maxLen if no natural break found
		if (splitIdx <= 0) {
			splitIdx = maxLen;
		}

		chunks.push(remaining.slice(0, splitIdx));
		remaining = remaining.slice(splitIdx).replace(/^\n+/, ""); // trim leading newlines on next chunk
	}

	return chunks;
}

export interface SplitAndSendResult {
	chunks: number;
	results: Array<{ content: string }>;
}

/**
 * Split a long message and send each chunk sequentially via Telegram.
 * Each chunk is independently credential-filtered and PII-scrubbed.
 */
export async function splitAndSend(
	args: { text: string },
	env: Pick<Env, "TELEGRAM_BOT_TOKEN" | "TELEGRAM_CHAT_ID">,
	sendFn: typeof sendTelegramMessageHandler = sendTelegramMessageHandler,
	delayMs: number = INTER_MESSAGE_DELAY_MS,
): Promise<SplitAndSendResult> {
	const chunks = splitTelegramText(args.text);
	const results: Array<{ content: string }> = [];

	for (let i = 0; i < chunks.length; i++) {
		const chunk = chunks[i] ?? "";
		// Per-chunk security filtering (Invariant #1, #10)
		const safeChunk = scrubPii(filterCredentials(chunk));

		const result = await sendFn({ text: safeChunk }, env);
		results.push(result);

		// Delay between sends (skip after last message)
		if (i < chunks.length - 1 && delayMs > 0) {
			await new Promise((resolve) => setTimeout(resolve, delayMs));
		}
	}

	return { chunks: chunks.length, results };
}

export const sendTelegramMessageTool = {
	name: "send_telegram_message",
	description: "Send a message to the user via Telegram",
	inputSchema: SendTelegramMessageSchema,
	requiresHitl: false as const,
	credentialKey: "TELEGRAM_BOT_TOKEN",
	handler: sendTelegramMessageHandler,
};
