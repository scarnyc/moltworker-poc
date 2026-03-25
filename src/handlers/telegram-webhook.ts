import type { Context } from "hono";
import { z } from "zod";
import { timingSafeEqual } from "../security/timing-safe";
import { sendTelegramChatAction } from "../tools/telegram";
import type { Env } from "../types";
import { handleTelegramDelegation } from "./telegram-delegation";

const CallbackQuerySchema = z.object({
	callback_query: z.object({
		id: z.string(),
		data: z.string(),
		from: z.object({
			id: z.number(),
		}),
	}),
});

const TextMessageSchema = z.object({
	message: z.object({
		message_id: z.number(),
		chat: z.object({ id: z.number() }),
		text: z.string(),
		reply_to_message: z.object({ message_id: z.number() }).optional(),
		message_thread_id: z.number().optional(),
	}),
});

/**
 * POST /api/telegram/webhook — Handle Telegram callback queries (HITL buttons)
 *
 * When user taps Approve or Deny on the inline keyboard, Telegram sends
 * a callback_query to this webhook. We:
 * 1. Validate the sender is the authorized Telegram user
 * 2. Parse "approve:conf-xxx" or "deny:conf-xxx"
 * 3. Update D1 pending_confirmations (status + resolved_at)
 * 4. Answer the callback query (removes loading spinner in Telegram)
 */
export async function handleTelegramWebhook(c: Context<{ Bindings: Env }>): Promise<Response> {
	const configuredSecret = (c.env as unknown as Record<string, string>).TELEGRAM_WEBHOOK_SECRET;
	if (!configuredSecret) {
		console.error("SECURITY: TELEGRAM_WEBHOOK_SECRET not configured — webhook disabled");
		return c.json({ ok: false, error: "Webhook not configured" }, 503);
	}
	const webhookSecret = c.req.header("X-Telegram-Bot-Api-Secret-Token");
	if (!webhookSecret || !timingSafeEqual(webhookSecret, configuredSecret)) {
		console.warn("Telegram webhook: invalid or missing secret token");
		return c.json({ ok: false, error: "Invalid webhook secret" }, 401);
	}

	const body = await c.req.json().catch(() => null);
	const parsed = CallbackQuerySchema.safeParse(body);

	if (!parsed.success) {
		// Not a callback query — check if it's a text message for ad-hoc delegation
		const textParsed = TextMessageSchema.safeParse(body);
		if (textParsed.success) {
			const msg = textParsed.data.message;
			const authorizedChatId = Number(c.env.TELEGRAM_CHAT_ID);
			if (msg.chat.id !== authorizedChatId) {
				return c.json({ error: "Unauthorized user" }, 403);
			}
			// Send typing indicator immediately for instant UX feedback (never throws)
			c.executionCtx.waitUntil(sendTelegramChatAction(c.env));
			// Fire-and-forget delegation; respond 200 immediately to Telegram
			c.executionCtx.waitUntil(
				handleTelegramDelegation(c.env, {
					chatId: String(msg.chat.id),
					messageText: msg.text,
					messageId: msg.message_id,
					replyToMessageId: msg.reply_to_message?.message_id,
					threadId: msg.message_thread_id,
				}).catch((err) => {
					console.error(
						`[telegram-webhook] CRITICAL: Unhandled delegation error for chat=${msg.chat.id} msg=${msg.message_id}: ${err instanceof Error ? err.stack || err.message : String(err)}`,
					);
				}),
			);
			return c.json({ ok: true });
		}
		// Neither callback query nor text message — ignore
		return c.json({ ok: true });
	}

	const { callback_query } = parsed.data;

	// Validate sender is the authorized Telegram user
	const authorizedChatId = Number(c.env.TELEGRAM_CHAT_ID);
	if (callback_query.from.id !== authorizedChatId) {
		return c.json({ error: "Unauthorized user" }, 403);
	}

	// Parse action:confirmationId — expect exactly one colon separator
	const colonIndex = callback_query.data.indexOf(":");
	if (colonIndex === -1) {
		return c.json({ error: "Invalid callback data" }, 400);
	}
	const action = callback_query.data.slice(0, colonIndex);
	const confirmationId = callback_query.data.slice(colonIndex + 1);

	// Validate confirmation ID format (defense-in-depth before D1 query)
	const CONFIRMATION_ID_REGEX = /^conf-[a-f0-9]{8,36}$/;
	if (
		!confirmationId ||
		!CONFIRMATION_ID_REGEX.test(confirmationId) ||
		!["approve", "deny"].includes(action)
	) {
		return c.json({ error: "Invalid callback data" }, 400);
	}

	const status = action === "approve" ? "approved" : "denied";

	// Update D1 — only transition from pending to prevent double-resolution
	const result = await c.env.DB.prepare(
		"UPDATE pending_confirmations SET status = ?, resolved_at = ? WHERE id = ? AND status = 'pending'",
	)
		.bind(status, new Date().toISOString(), confirmationId)
		.run();

	if (result.meta.changes === 0) {
		console.warn(`[telegram-webhook] Confirmation ${confirmationId} not found or already resolved`);
		return c.json({ ok: true, status: "already_resolved" });
	}

	// Answer callback query (removes loading spinner in Telegram)
	const ackRes = await fetch(
		`https://api.telegram.org/bot${c.env.TELEGRAM_BOT_TOKEN}/answerCallbackQuery`,
		{
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				callback_query_id: callback_query.id,
				text: status === "approved" ? "Action approved" : "Action denied",
			}),
		},
	);

	if (!ackRes.ok) {
		console.error(`[telegram-webhook] answerCallbackQuery failed: ${ackRes.status}`);
	}

	return c.json({ ok: true, status });
}
