import type { Context } from "hono";
import { refreshReadOnlyToken } from "../services/google-oauth";
import type { Env } from "../types";

/**
 * POST /api/sandbox/google-auth
 *
 * Called by the Productivity Container (or by scheduled cron) to get a fresh
 * read-only Google access token. The container uses this for GWS CLI operations.
 *
 * Security: Requires SANDBOX_AUTH_TOKEN. Returns only read-only scoped token.
 * Uses GOOGLE_FULL_SCOPE_REFRESH_TOKEN but requests only read-only scopes —
 * the resulting access token is scope-limited to readonly regardless of which
 * refresh token is used (scopes are requested, not inherited from the refresh token).
 */
export async function handleGoogleAuth(c: Context<{ Bindings: Env }>): Promise<Response> {
	try {
		const result = await refreshReadOnlyToken({
			clientId: c.env.GOOGLE_CLIENT_ID,
			clientSecret: c.env.GOOGLE_CLIENT_SECRET,
			refreshToken: c.env.GOOGLE_FULL_SCOPE_REFRESH_TOKEN,
		});

		return c.json({
			access_token: result.accessToken,
			expires_in: result.expiresIn,
			scope: "readonly",
		});
	} catch (err) {
		const message = err instanceof Error ? err.message : "Token refresh failed";
		console.error(`[google-auth] OAuth refresh failed: ${message}`);
		// SECURITY: never include credential values in error response
		return c.json({ error: "Token refresh failed" }, 502);
	}
}
