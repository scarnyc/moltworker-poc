/**
 * Telegram bot access control — multi-user allowlist + passphrase gate.
 *
 * Three layers of defense:
 * 1. Allowlist: comma-separated TELEGRAM_CHAT_ID env var parsed into a Set<number>
 * 2. Passphrase gate: KV-backed authentication with 24h TTL (TELEGRAM_ACCESS_TOKEN secret)
 * 3. Rate limiting: per-user SessionRateLimiter (configured in webhook handler)
 */

import { timingSafeEqual } from "./timing-safe";

/**
 * Parse a comma-separated list of Telegram chat/user IDs into a Set.
 * Tolerates whitespace, skips empty/invalid entries.
 * Single-value input (e.g., "1234567890") works as a single-element set.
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
