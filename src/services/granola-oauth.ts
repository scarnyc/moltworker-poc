import { validateEgressUrl } from "../security/network-policy";

const GRANOLA_TOKEN_URL = "https://mcp-auth.granola.ai/oauth2/token";

export interface GranolaOAuthCredentials {
	clientId: string;
	refreshToken: string;
}

export interface GranolaTokenResult {
	accessToken: string;
	expiresIn: number;
	/** New refresh token if the server rotated it; undefined if unchanged. */
	newRefreshToken?: string;
}

interface GranolaTokenResponse {
	access_token: string;
	expires_in: number;
	token_type: string;
	refresh_token?: string;
}

/**
 * Refresh a Granola OAuth access token using the stored refresh token.
 * Granola uses PKCE (public client) — no client_secret needed.
 */
export async function refreshGranolaToken(creds: GranolaOAuthCredentials): Promise<GranolaTokenResult> {
	validateEgressUrl(GRANOLA_TOKEN_URL);

	const body = new URLSearchParams({
		client_id: creds.clientId,
		refresh_token: creds.refreshToken,
		grant_type: "refresh_token",
	});

	const response = await fetch(GRANOLA_TOKEN_URL, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: body.toString(),
	});

	if (!response.ok) {
		const errorText = await response.text().catch(() => "unknown");
		let errorCode = `HTTP ${response.status}`;
		try {
			const parsed = JSON.parse(errorText) as { error?: string; error_description?: string };
			errorCode = parsed.error ?? errorCode;
		} catch {
			// Non-JSON error body
		}
		throw new Error(`Granola OAuth refresh failed: ${errorCode}`);
	}

	const data = (await response.json()) as GranolaTokenResponse;

	return {
		accessToken: data.access_token,
		expiresIn: data.expires_in,
		...(data.refresh_token ? { newRefreshToken: data.refresh_token } : {}),
	};
}
