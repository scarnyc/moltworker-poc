const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";

/** Read-only scopes — used by Worker for Google API read tools */
export const READONLY_SCOPES = [
	"https://www.googleapis.com/auth/gmail.readonly",
	"https://www.googleapis.com/auth/calendar.readonly",
	"https://www.googleapis.com/auth/calendar.events.readonly",
	"https://www.googleapis.com/auth/drive.readonly",
	"https://www.googleapis.com/auth/keep.readonly",
] as const;

/** Full scopes — Worker-only, used for HITL-gated write operations */
export const FULL_SCOPES = [
	"https://www.googleapis.com/auth/gmail.send",
	"https://www.googleapis.com/auth/calendar.events",
	"https://www.googleapis.com/auth/keep",
] as const;

interface OAuthCredentials {
	clientId: string;
	clientSecret: string;
	refreshToken: string;
}

interface TokenResult {
	accessToken: string;
	expiresIn: number;
}

interface GoogleOAuthResponse {
	access_token: string;
	expires_in: number;
	token_type: string;
}
async function refreshToken(creds: OAuthCredentials): Promise<TokenResult> {
	// NOTE: Do NOT pass "scope" on refresh. Scopes are bound to the refresh
	// token at consent time. Passing scopes here causes "invalid_scope" if
	// the token was granted different scopes (e.g., Keep scopes omitted
	// from the setup script but present in READONLY_SCOPES).
	const body = new URLSearchParams({
		client_id: creds.clientId,
		client_secret: creds.clientSecret,
		refresh_token: creds.refreshToken,
		grant_type: "refresh_token",
	});

	const response = await fetch(GOOGLE_TOKEN_URL, {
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
			// Non-JSON error body (HTML 503, plain text, etc.)
		}
		throw new Error(`Google OAuth refresh failed: ${errorCode}`);
	}

	const data = (await response.json()) as GoogleOAuthResponse;

	return {
		accessToken: data.access_token,
		expiresIn: data.expires_in,
	};
}

/** Refresh a read-only access token (safe for container injection, 1h lifetime) */
export async function refreshReadOnlyToken(creds: OAuthCredentials): Promise<TokenResult> {
	return refreshToken(creds);
}

/** Refresh a full-scope access token (Worker-only, for HITL-gated write operations) */
export async function refreshFullScopeToken(creds: OAuthCredentials): Promise<TokenResult> {
	return refreshToken(creds);
}
