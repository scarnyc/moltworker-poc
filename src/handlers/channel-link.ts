import type { Context } from "hono";
import { z } from "zod";
import { AuditLogger } from "../services/audit-logger";
import type { Env } from "../types";

const NONCE_PREFIX = "channel-link-nonce:";

const QuerySchema = z.object({
	channel: z.enum(["telegram"]),
	uid: z.string().min(1).max(64).regex(/^[a-zA-Z0-9_-]+$/),
	nonce: z.string().min(16).max(128).regex(/^[a-zA-Z0-9_-]+$/),
});

/**
 * GET /auth/channel-link — CF Access protected callback for channel identity linking.
 *
 * Flow: user clicks auth link in Telegram → CF Access intercepts → user authenticates
 * with MFA → CF Access sets JWT cookie → request reaches this handler.
 *
 * Validates nonce (KV, single-use, 10min TTL), then upserts a mapping in D1
 * `channel_identities` linking the channel user to their CF Access email.
 */
export async function handleChannelLink(c: Context<{ Bindings: Env }>): Promise<Response> {
	const auditLogger = new AuditLogger(c.env.DB);
	const userId = c.get("userId");

	if (!userId || userId === "dev-user") {
		return c.json({ error: "CF Access identity required" }, 401);
	}

	// Validate query params
	const parsed = QuerySchema.safeParse(c.req.query());
	if (!parsed.success) {
		return c.json({ error: "Invalid or missing query parameters" }, 400);
	}
	const { channel, uid, nonce } = parsed.data;

	// Validate and consume nonce (single-use)
	const nonceKey = `${NONCE_PREFIX}${nonce}`;
	const nonceValue = await c.env.KV.get(nonceKey);
	if (!nonceValue) {
		return c.html(renderErrorPage("Link Expired", "This link has expired or was already used. Request a new one from the bot."), 400);
	}

	// Nonce is bound to channel:uid — prevent cross-channel/cross-user replay
	const expected = `${channel}:${uid}`;
	if (nonceValue !== expected) {
		return c.html(renderErrorPage("Invalid Link", "This link does not match your account. Request a new one."), 400);
	}

	// Consume nonce — delete before D1 write to prevent replay on D1 failure
	await c.env.KV.delete(nonceKey);

	// Upsert channel identity mapping (30-day expiry)
	const now = new Date().toISOString();
	const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();

	try {
		await c.env.DB.prepare(
			`INSERT INTO channel_identities (channel, channel_user_id, cf_access_email, verified_at, expires_at)
			 VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT (channel, channel_user_id)
			 DO UPDATE SET cf_access_email = excluded.cf_access_email,
			               verified_at = excluded.verified_at,
			               expires_at = excluded.expires_at`,
		)
			.bind(channel, uid, userId, now, expiresAt)
			.run();
	} catch (err) {
		console.error(
			`[channel-link] D1 upsert failed for channel=${channel} uid=${uid} email=${userId}: ${err instanceof Error ? err.message : String(err)}`,
		);
		// Restore nonce so user can retry (5-min grace window)
		try {
			await c.env.KV.put(nonceKey, expected, { expirationTtl: 300 });
		} catch {
			/* KV restore is best-effort */
		}
		return c.html(
			renderErrorPage(
				"Linking Failed",
				"Your identity could not be saved due to a temporary error. Please try the link again, or request a new one from the bot.",
			),
			500,
		);
	}

	// Audit the linking event
	auditLogger.logBestEffort({
		request_id: crypto.randomUUID(),
		action: "channel_identity_linked",
		actor: userId,
		details: JSON.stringify({ channel, channelUserId: uid }),
	});

	return c.html(renderSuccessPage(userId, channel));
}

function renderSuccessPage(email: string, channel: string): string {
	const safeEmail = escapeHtml(email);
	const safeChannel = escapeHtml(channel);
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Identity Verified</title>
<style>
  body { font-family: system-ui, sans-serif; background: #0f172a; color: #e2e8f0; display: flex; justify-content: center; align-items: center; min-height: 100vh; margin: 0; }
  .card { text-align: center; max-width: 400px; padding: 2rem; }
  h1 { font-size: 1.5rem; margin-bottom: 0.5rem; color: #22c55e; }
  p { color: #94a3b8; }
  .email { color: #60a5fa; font-weight: 600; }
</style>
</head>
<body><div class="card"><h1>Identity Verified</h1><p>Linked as <span class="email">${safeEmail}</span> on ${safeChannel}.</p><p>You can close this tab and return to ${safeChannel}.</p></div></body>
</html>`;
}

function renderErrorPage(title: string, message: string): string {
	const safeTitle = escapeHtml(title);
	const safeMessage = escapeHtml(message);
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeTitle}</title>
<style>
  body { font-family: system-ui, sans-serif; background: #0f172a; color: #e2e8f0; display: flex; justify-content: center; align-items: center; min-height: 100vh; margin: 0; }
  .card { text-align: center; max-width: 400px; padding: 2rem; }
  h1 { font-size: 1.5rem; margin-bottom: 0.5rem; color: #ef4444; }
  p { color: #94a3b8; }
</style>
</head>
<body><div class="card"><h1>${safeTitle}</h1><p>${safeMessage}</p></div></body>
</html>`;
}

function escapeHtml(s: string): string {
	return s
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}
