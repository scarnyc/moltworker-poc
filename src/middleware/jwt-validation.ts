import type { MiddlewareHandler } from "hono";
import { AuthenticationError } from "../errors";
import type { Env, JwtClaims } from "../types";

declare module "hono" {
	interface ContextVariableMap {
		userId: string;
		jwtClaims: JwtClaims | null;
	}
}

// ---------------------------------------------------------------------------
// JWKS cache — fetched from CF Access, cached for 1 hour
// ---------------------------------------------------------------------------

const JWKS_CACHE_TTL_MS = 3_600_000;

interface JwksCache {
	keys: Map<string, CryptoKey>;
	fetchedAt: number;
}

let jwksCache: JwksCache | null = null;

interface JwkEntry {
	kid: string;
	kty: string;
	alg: string;
	n: string;
	e: string;
	use?: string;
}

/**
 * Fetch and cache JWKS from Cloudflare Access.
 * Keys are imported as CryptoKey objects for RS256 verification.
 */
async function fetchJwks(teamDomain: string): Promise<Map<string, CryptoKey>> {
	if (jwksCache && Date.now() - jwksCache.fetchedAt < JWKS_CACHE_TTL_MS) {
		return jwksCache.keys;
	}

	if (!/^[a-z0-9-]+\.cloudflareaccess\.com$/.test(teamDomain)) {
		throw new AuthenticationError("CF_ACCESS_TEAM_DOMAIN must match *.cloudflareaccess.com");
	}

	const url = `https://${teamDomain}/cdn-cgi/access/certs`;
	const response = await fetch(url);
	if (!response.ok) {
		throw new AuthenticationError(`JWKS fetch failed: HTTP ${response.status} from ${url}`);
	}

	const body = (await response.json()) as { keys?: JwkEntry[] };
	if (!body.keys || !Array.isArray(body.keys)) {
		throw new AuthenticationError("JWKS response missing keys array");
	}

	const keys = new Map<string, CryptoKey>();
	for (const jwk of body.keys) {
		if (jwk.kty !== "RSA" || !jwk.kid) continue;
		try {
			const cryptoKey = await crypto.subtle.importKey(
				"jwk",
				{ kty: jwk.kty, n: jwk.n, e: jwk.e, alg: "RS256" },
				{ name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
				false,
				["verify"],
			);
			keys.set(jwk.kid, cryptoKey);
		} catch (err) {
			console.warn(
				`JWKS: failed to import key kid=${jwk.kid}: ${err instanceof Error ? err.message : err}`,
			);
		}
	}

	if (keys.size === 0) {
		throw new AuthenticationError("JWKS: no usable RSA keys found");
	}

	jwksCache = { keys, fetchedAt: Date.now() };
	return keys;
}

/** Exported for testing — allows tests to inject keys without real JWKS fetch. */
export function _injectJwksForTest(keys: Map<string, CryptoKey>): void {
	jwksCache = { keys, fetchedAt: Date.now() };
}

/** Exported for testing — clears the JWKS cache. */
export function _clearJwksCache(): void {
	jwksCache = null;
}

// ---------------------------------------------------------------------------
// Base64url helpers
// ---------------------------------------------------------------------------

function base64urlDecode(str: string): Uint8Array {
	const base64 = str.replace(/-/g, "+").replace(/_/g, "/");
	const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), "=");
	const binary = atob(padded);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) {
		bytes[i] = binary.charCodeAt(i);
	}
	return bytes;
}

// ---------------------------------------------------------------------------
// JWT verification
// ---------------------------------------------------------------------------

interface VerifyJwtOptions {
	token: string;
	teamDomain: string;
	expectedAud?: string;
	forceRefresh?: boolean;
}

interface VerifyJwtResult {
	userId: string;
	payload: JwtClaims;
}

async function verifyJwtSignature(options: VerifyJwtOptions): Promise<VerifyJwtResult> {
	const { token, teamDomain, expectedAud, forceRefresh = false } = options;

	const parts = token.split(".");
	if (parts.length !== 3) {
		throw new AuthenticationError("Malformed JWT: expected 3 parts");
	}

	const [headerB64, payloadB64, signatureB64] = parts;
	if (!headerB64 || !payloadB64 || !signatureB64) {
		throw new AuthenticationError("Malformed JWT: empty part");
	}

	// Parse header to get kid
	let header: { kid?: string; alg?: string };
	try {
		header = JSON.parse(new TextDecoder().decode(base64urlDecode(headerB64))) as {
			kid?: string;
			alg?: string;
		};
	} catch {
		throw new AuthenticationError("Malformed JWT: invalid header JSON");
	}

	if (header.alg !== "RS256") {
		throw new AuthenticationError(`Unsupported JWT algorithm: ${header.alg ?? "none"}`);
	}

	if (!header.kid) {
		throw new AuthenticationError("JWT missing kid in header");
	}

	const keys = await fetchJwks(teamDomain);
	const key = keys.get(header.kid);
	if (!key) {
		// Retry once with a fresh JWKS fetch in case keys were rotated
		if (!forceRefresh) {
			jwksCache = null;
			return verifyJwtSignature({ ...options, forceRefresh: true });
		}
		throw new AuthenticationError(`JWT kid "${header.kid}" not found in JWKS`);
	}

	// Verify signature: sign input is "header.payload" as bytes
	const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
	const signature = base64urlDecode(signatureB64);

	let valid: boolean;
	try {
		valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, signature, signingInput);
	} catch (err) {
		throw new AuthenticationError(
			`JWT signature verification error: ${err instanceof Error ? err.message : "crypto error"}`,
		);
	}

	if (!valid) {
		throw new AuthenticationError("JWT signature verification failed");
	}

	// Parse and validate payload claims
	let payload: JwtClaims;
	try {
		payload = JSON.parse(new TextDecoder().decode(base64urlDecode(payloadB64))) as JwtClaims;
	} catch {
		throw new AuthenticationError("Malformed JWT: invalid payload JSON");
	}

	const now = Math.floor(Date.now() / 1000);
	if (typeof payload.exp !== "number" || payload.exp < now) {
		throw new AuthenticationError("JWT expired or missing expiration");
	}

	// Validate audience claim when CF_ACCESS_AUD is configured
	if (expectedAud) {
		const tokenAud = payload.aud;
		const audMatch = Array.isArray(tokenAud)
			? tokenAud.includes(expectedAud)
			: tokenAud === expectedAud;
		if (!audMatch) {
			throw new AuthenticationError("JWT audience mismatch");
		}
	}

	const userId = payload.sub || payload.email;
	if (!userId) {
		throw new AuthenticationError("JWT missing identity claim: neither 'sub' nor 'email' present");
	}

	return { userId, payload };
}

// ---------------------------------------------------------------------------
// Middleware
// ---------------------------------------------------------------------------

export const jwtValidationMiddleware: MiddlewareHandler<{
	Bindings: Env;
}> = async (c, next) => {
	const jwtHeader = c.req.header("CF-Access-Jwt-Assertion");

	if (!jwtHeader) {
		if (c.env.ENVIRONMENT === "development") {
			console.warn(`[${c.get("requestId")}] JWT validation BYPASSED — development mode`);
			c.set("userId", "dev-user");
			c.set("jwtClaims", null);
			await next();
			return;
		}
		throw new AuthenticationError("Missing CF-Access-Jwt-Assertion header");
	}

	const teamDomain = c.env.CF_ACCESS_TEAM_DOMAIN;
	if (!teamDomain) {
		throw new AuthenticationError("CF_ACCESS_TEAM_DOMAIN not configured");
	}

	try {
		const { userId, payload } = await verifyJwtSignature({
			token: jwtHeader,
			teamDomain,
			expectedAud: c.env.CF_ACCESS_AUD,
		});

		c.set("userId", userId);
		c.set("jwtClaims", payload);
	} catch (err) {
		if (err instanceof AuthenticationError) throw err;
		const message = err instanceof Error ? err.message : String(err);
		console.error(`[${c.get("requestId")}] JWT verification failure: ${message}`);
		throw new AuthenticationError(`Invalid JWT: ${message}`);
	}

	await next();
};
