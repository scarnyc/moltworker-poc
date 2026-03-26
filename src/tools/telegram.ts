import { z } from "zod";
import { validateEgressUrl } from "../security/network-policy";
import type { Env } from "../types";

export const SendTelegramMessageSchema = z.object({
	text: z.string().min(1, "Message text is required"),
	parseMode: z.enum(["Markdown", "HTML", "MarkdownV2"]).optional(),
});

async function sendTelegramMessageHandler(
	args: z.infer<typeof SendTelegramMessageSchema>,
	env: Pick<Env, "TELEGRAM_BOT_TOKEN" | "TELEGRAM_CHAT_ID">,
): Promise<{ content: string }> {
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
	const data = await res.json();
	return { content: JSON.stringify(data) };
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

export const sendTelegramMessageTool = {
	name: "send_telegram_message",
	description: "Send a message to the user via Telegram",
	inputSchema: SendTelegramMessageSchema,
	requiresHitl: false as const,
	credentialKey: "TELEGRAM_BOT_TOKEN",
	handler: sendTelegramMessageHandler,
};
