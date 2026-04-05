import type { Context } from "hono";
import { z } from "zod";
import { SessionRateLimiter } from "../security/rate-limiter";
import {
	authenticateUser,
	generateAuthLink,
	isAuthenticated,
	isAuthorizedUser,
	isValidPassphrase,
	lookupChannelIdentity,
	parseAllowedChatIds,
} from "../security/telegram-access";
import { validateEgressUrl } from "../security/network-policy";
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

/** Per-user rate limiter for Telegram webhook — 10 requests/minute per user. */
const telegramRateLimiter = new SessionRateLimiter({
	maxRequestsPerMinute: 10,
	windowMs: 60_000,
});

/**
 * Send a simple text reply to a specific Telegram chat.
 * Best-effort — logs failures but never throws.
 */
async function sendReply(botToken: string, chatId: number, text: string): Promise<void> {
	try {
		const url = `https://api.telegram.org/bot${botToken}/sendMessage`;
		validateEgressUrl(url); // Invariant #8: defense-in-depth SSRF check
		const res = await fetch(url, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ chat_id: chatId, text }),
		});
		if (!res.ok) {
			console.warn(`[telegram-webhook] sendReply failed: ${res.status}`);
		}
	} catch (err) {
		console.warn(
			`[telegram-webhook] sendReply error: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
}

/**
 * POST /api/telegram/webhook — Handle Telegram webhook updates.
 *
 * Security layers (in order):
 * 1. Webhook secret validation (timing-safe)
 * 2. Multi-user allowlist (comma-separated TELEGRAM_CHAT_ID)
 * 3. Per-user rate limiting (10 req/min)
 * 4. Passphrase gate (KV-backed, optional — requires TELEGRAM_ACCESS_TOKEN secret)
 *
 * Handles two update types:
 * - callback_query: HITL confirmation buttons (approve/deny)
 * - message with text: Ad-hoc delegation to OpenClaw container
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
	const allowedIds = parseAllowedChatIds(c.env.TELEGRAM_CHAT_ID);
	const parsed = CallbackQuerySchema.safeParse(body);

	if (!parsed.success) {
		// Not a callback query — check if it's a text message for ad-hoc delegation
		const textParsed = TextMessageSchema.safeParse(body);
		if (textParsed.success) {
			const msg = textParsed.data.message;

			// Layer 2: Multi-user allowlist
			if (!isAuthorizedUser(msg.chat.id, allowedIds)) {
				return c.json({ ok: true }); // Silent ignore — don't leak valid/invalid user info
			}

			// Layer 3: Per-user rate limiting
			const rateResult = telegramRateLimiter.check(String(msg.chat.id));
			if (!rateResult.allowed) {
				console.warn(
					`[telegram-webhook] Rate limited user=${msg.chat.id} retryAfter=${rateResult.retryAfterMs}ms`,
				);
				return c.json({ ok: true }); // Silent — don't leak rate limit info to Telegram
			}

			// Layer 4: CF Access identity gate
			let linkedEmail: string | null = null;
			try {
				linkedEmail = await lookupChannelIdentity(
					c.env.DB,
					"telegram",
					String(msg.chat.id),
				);
			} catch (err) {
				console.error(
					`[telegram-webhook] D1 identity lookup failed for chat=${msg.chat.id}: ${err instanceof Error ? err.message : String(err)} — falling back to legacy auth`,
				);
			}
			if (!linkedEmail) {
				// Fallback: legacy passphrase gate (TELEGRAM_ACCESS_TOKEN) during migration
				const accessToken = (c.env as unknown as Record<string, string | undefined>)
					.TELEGRAM_ACCESS_TOKEN;
				if (accessToken) {
					const authed = await isAuthenticated(msg.chat.id, c.env.KV);
					if (!authed) {
						if (isValidPassphrase(msg.text, accessToken)) {
							await authenticateUser(msg.chat.id, c.env.KV);
							c.executionCtx.waitUntil(
								sendReply(
									c.env.TELEGRAM_BOT_TOKEN,
									msg.chat.id,
									"Access granted. You can now use this bot.",
								),
							);
							return c.json({ ok: true });
						}
						// Wrong passphrase — prompt without revealing what's expected
						c.executionCtx.waitUntil(
							sendReply(
								c.env.TELEGRAM_BOT_TOKEN,
								msg.chat.id,
								"Please send the access token to use this bot.",
							),
						);
						return c.json({ ok: true });
					}
					// Passphrase-authed → fall through to delegation
				} else {
					// No passphrase gate AND no CF Access identity — send auth link
					try {
						const authUrl = await generateAuthLink(
							c.env.KV,
							c.env.WORKER_URL,
							"telegram",
							String(msg.chat.id),
						);
						c.executionCtx.waitUntil(
							sendReply(
								c.env.TELEGRAM_BOT_TOKEN,
								msg.chat.id,
								`Please verify your identity to use this bot:\n${authUrl}`,
							),
						);
					} catch (err) {
						console.error(
							`[telegram-webhook] Failed to generate auth link for chat=${msg.chat.id}: ${err instanceof Error ? err.message : String(err)}`,
						);
					}
					return c.json({ ok: true });
				}
			}

			// /new command — expire active session so next message gets fresh container
			if (msg.text.trim().toLowerCase() === "/new") {
				c.executionCtx.waitUntil(
					(async () => {
						try {
							const doId = c.env.SESSIONS_DO.idFromName(String(msg.chat.id));
							const stub = c.env.SESSIONS_DO.get(doId);
							await stub.fetch(
								new Request("https://do/rpc", {
									method: "POST",
									headers: { "Content-Type": "application/json" },
									body: JSON.stringify({ method: "clearActiveSession" }),
								}),
							);
							await sendReply(
								c.env.TELEGRAM_BOT_TOKEN,
								msg.chat.id,
								"Session cleared. Next message will start a fresh container.",
							);
						} catch (err) {
							console.error(`[telegram-webhook] /new command failed: ${err instanceof Error ? err.message : String(err)}`);
						}
					})(),
				);
				return c.json({ ok: true });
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

	// Layer 2: Multi-user allowlist (callback queries)
	if (!isAuthorizedUser(callback_query.from.id, allowedIds)) {
		return c.json({ ok: true }); // Silent ignore
	}

	// Layer 3: Per-user rate limiting (callback queries)
	const rateResult = telegramRateLimiter.check(String(callback_query.from.id));
	if (!rateResult.allowed) {
		console.warn(
			`[telegram-webhook] Rate limited callback user=${callback_query.from.id} retryAfter=${rateResult.retryAfterMs}ms`,
		);
		return c.json({ ok: true });
	}

	// Note: Callback queries skip the passphrase gate — the user already authenticated
	// when they sent the original message that created the HITL confirmation.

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
	const ackUrl = `https://api.telegram.org/bot${c.env.TELEGRAM_BOT_TOKEN}/answerCallbackQuery`;
	validateEgressUrl(ackUrl); // Invariant #8: defense-in-depth SSRF check
	const ackRes = await fetch(ackUrl, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			callback_query_id: callback_query.id,
			text: status === "approved" ? "Action approved" : "Action denied",
		}),
	});

	if (!ackRes.ok) {
		console.error(`[telegram-webhook] answerCallbackQuery failed: ${ackRes.status}`);
	}

	return c.json({ ok: true, status });
}

/** Exported for testing only. */
export { telegramRateLimiter as _telegramRateLimiter };
