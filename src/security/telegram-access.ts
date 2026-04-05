/**
 * Telegram bot access control — multi-user allowlist + CF Access identity linking.
 *
 * Four layers of defense:
 * 1. Allowlist: comma-separated TELEGRAM_CHAT_ID env var parsed into a Set<number>
 * 2. CF Access identity gate: D1-backed channel_identities table (30-day TTL)
 * 3. Rate limiting: per-user SessionRateLimiter (configured in webhook handler)
 * 4. Legacy passphrase gate: KV-backed authentication with 24h TTL (fallback during migration)
 */

import { timingSafeEqual } from "./timing-safe";

/**
 * Parse a comma-separated list of Telegram chat/user IDs into a Set.
 * Tolerates whitespace, skips empty/invalid entries.
 * Single-value input (e.g., "8614787647") works as a single-element set.
 */
export function parseAllowedChatIds(raw: string): Set<number> {
	return new Set(
		raw
			.split(",")
			.map((s) => s.trim())
			.filter((s) => s.length > 0)
			.map(Number)
			.filter((n) => Number.isFinite(n) && n > 0),
	);
}

/** Check if a user ID is in the allowlist. */
export function isAuthorizedUser(userId: number, allowedIds: Set<number>): boolean {
	return allowedIds.has(userId);
}

/** KV key prefix for passphrase-authenticated users. */
const AUTH_KEY_PREFIX = "tg-auth:";

/** Default authentication TTL: 24 hours. */
const DEFAULT_AUTH_TTL_SECONDS = 86400;

/**
 * Check if a user has already authenticated via passphrase.
 * Returns true if KV contains the auth key (not yet expired).
 */
export async function isAuthenticated(userId: number, kv: KVNamespace): Promise<boolean> {
	const val = await kv.get(`${AUTH_KEY_PREFIX}${userId}`);
	return val !== null;
}

/**
 * Mark a user as authenticated in KV with a TTL.
 * KV expiration handles automatic cleanup — no manual revocation needed.
 */
export async function authenticateUser(
	userId: number,
	kv: KVNamespace,
	ttlSeconds: number = DEFAULT_AUTH_TTL_SECONDS,
): Promise<void> {
	await kv.put(`${AUTH_KEY_PREFIX}${userId}`, "1", { expirationTtl: ttlSeconds });
}

/**
 * Check if a message text matches the configured access token.
 * Uses timing-safe comparison to prevent brute-force timing attacks.
 * Returns false if no access token is configured (gate disabled).
 */
export function isValidPassphrase(messageText: string, configuredToken: string): boolean {
	return timingSafeEqual(messageText.trim(), configuredToken);
}

// ---------------------------------------------------------------------------
// CF Access channel identity linking
// ---------------------------------------------------------------------------

const NONCE_PREFIX = "channel-link-nonce:";
const NONCE_TTL_SECONDS = 600; // 10 minutes

/**
 * Look up linked CF Access identity for a channel user.
 * Returns the email if linked and not expired, null otherwise.
 */
export async function lookupChannelIdentity(
	db: D1Database,
	channel: string,
	channelUserId: string,
): Promise<string | null> {
	const row = await db
		.prepare(
			"SELECT cf_access_email, expires_at FROM channel_identities WHERE channel = ? AND channel_user_id = ?",
		)
		.bind(channel, channelUserId)
		.first<{ cf_access_email: string; expires_at: string }>();

	if (!row) return null;

	// Check expiry — treat malformed dates as expired (NaN comparison = false)
	const expiresAt = new Date(row.expires_at);
	if (Number.isNaN(expiresAt.getTime()) || expiresAt < new Date()) return null;

	return row.cf_access_email;
}

/**
 * Generate a one-time CF Access auth link for channel identity linking.
 * Stores nonce in KV with 10-minute TTL, bound to channel:uid.
 */
export async function generateAuthLink(
	kv: KVNamespace,
	workerUrl: string,
	channel: string,
	uid: string,
): Promise<string> {
	const nonce = generateNonce();
	await kv.put(`${NONCE_PREFIX}${nonce}`, `${channel}:${uid}`, {
		expirationTtl: NONCE_TTL_SECONDS,
	});

	const base = workerUrl.replace(/\/$/, "");
	return `${base}/auth/channel-link?channel=${encodeURIComponent(channel)}&uid=${encodeURIComponent(uid)}&nonce=${nonce}`;
}

function generateNonce(): string {
	const bytes = new Uint8Array(24);
	crypto.getRandomValues(bytes);
	// URL-safe base64
	return btoa(String.fromCharCode(...bytes))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}
