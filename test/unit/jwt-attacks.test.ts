import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { AuthenticationError } from "../../src/errors";
import type { Env } from "../../src/types";
import {
	_clearJwksCache,
	_injectJwksForTest,
	jwtValidationMiddleware,
} from "../../src/middleware/jwt-validation";

// ---------------------------------------------------------------------------
// Helpers — build JWTs manually for attack simulation
// ---------------------------------------------------------------------------

function base64urlEncode(data: Uint8Array | string): string {
	const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
	const binary = String.fromCharCode(...bytes);
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function buildJwt(
	header: Record<string, unknown>,
	payload: Record<string, unknown>,
	signatureBytes?: Uint8Array,
): string {
	const h = base64urlEncode(JSON.stringify(header));
	const p = base64urlEncode(JSON.stringify(payload));
	const sig = signatureBytes ? base64urlEncode(signatureBytes) : base64urlEncode("fake-signature");
	return `${h}.${p}.${sig}`;
}

/** Generate an RSA key pair for test signing. */
async function generateTestKeyPair(): Promise<{
	privateKey: CryptoKey;
	publicKey: CryptoKey;
}> {
	const keyPair = await crypto.subtle.generateKey(
		{
			name: "RSASSA-PKCS1-v1_5",
			modulusLength: 2048,
			publicExponent: new Uint8Array([1, 0, 1]),
			hash: "SHA-256",
		},
		true,
		["sign", "verify"],
	);
	return { privateKey: keyPair.privateKey, publicKey: keyPair.publicKey };
}

/** Sign a JWT with a real RSA private key. */
async function signJwt(
	header: Record<string, unknown>,
	payload: Record<string, unknown>,
	privateKey: CryptoKey,
): Promise<string> {
	const h = base64urlEncode(JSON.stringify(header));
	const p = base64urlEncode(JSON.stringify(payload));
	const signingInput = new TextEncoder().encode(`${h}.${p}`);
	const signature = new Uint8Array(
		await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, signingInput),
	);
	return `${h}.${p}.${base64urlEncode(signature)}`;
}

// ---------------------------------------------------------------------------
// Test app — mirrors the Worker's global error handler so AuthenticationError
// thrown by jwtValidationMiddleware maps to HTTP 401.
// ---------------------------------------------------------------------------

function createJwtTestApp() {
	const app = new Hono<{ Bindings: Env }>();

	// Global error handler — same as worker.ts
	app.onError((err, c) => {
		if (err instanceof AuthenticationError) {
			return c.json({ error: "Authentication failed" }, 401);
		}
		return c.json({ error: "Internal server error" }, 500);
	});

	app.use("/control/*", jwtValidationMiddleware);
	app.get("/control/dashboard", (c) => c.json({ user: c.get("userId") }));
	return app;
}

const prodEnv = {
	CF_ACCESS_TEAM_DOMAIN: "<redacted-domain>.cloudflareaccess.com",
	CF_ACCESS_AUD: "test-aud-tag",
	ENVIRONMENT: "production",
} as unknown as Env;

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("JWT Attack Vectors", () => {
	let validPublicKey: CryptoKey;
	let validPrivateKey: CryptoKey;
	const KID = "test-kid-1";

	beforeAll(async () => {
		const kp = await generateTestKeyPair();
		validPublicKey = kp.publicKey;
		validPrivateKey = kp.privateKey;
	});

	afterEach(() => {
		_clearJwksCache();
	});

	describe("Algorithm confusion attacks", () => {
		it("rejects token with alg: none", async () => {
			_injectJwksForTest(new Map([[KID, validPublicKey]]));
			const token = buildJwt(
				{ alg: "none", kid: KID },
				{ sub: "attacker", exp: Math.floor(Date.now() / 1000) + 3600, aud: "test-aud-tag" },
			);
			const app = createJwtTestApp();
			const res = await app.request(
				new Request("http://localhost/control/dashboard", {
					headers: { "CF-Access-Jwt-Assertion": token },
				}),
				undefined,
				prodEnv,
			);
			expect(res.status).toBe(401);
		});

		it("rejects token with alg: HS256 when RS256 expected", async () => {
			_injectJwksForTest(new Map([[KID, validPublicKey]]));
			const token = buildJwt(
				{ alg: "HS256", kid: KID },
				{ sub: "attacker", exp: Math.floor(Date.now() / 1000) + 3600, aud: "test-aud-tag" },
			);
			const app = createJwtTestApp();
			const res = await app.request(
				new Request("http://localhost/control/dashboard", {
					headers: { "CF-Access-Jwt-Assertion": token },
				}),
				undefined,
				prodEnv,
			);
			expect(res.status).toBe(401);
		});

		it("rejects token with alg: ES256 (unsupported)", async () => {
			_injectJwksForTest(new Map([[KID, validPublicKey]]));
			const token = buildJwt(
				{ alg: "ES256", kid: KID },
				{ sub: "user", exp: Math.floor(Date.now() / 1000) + 3600, aud: "test-aud-tag" },
			);
			const app = createJwtTestApp();
			const res = await app.request(
				new Request("http://localhost/control/dashboard", {
					headers: { "CF-Access-Jwt-Assertion": token },
				}),
				undefined,
				prodEnv,
			);
			expect(res.status).toBe(401);
		});
	});

	describe("Expired / missing claims", () => {
		it("rejects token with exp in the past", async () => {
			_injectJwksForTest(new Map([[KID, validPublicKey]]));
			const token = await signJwt(
				{ alg: "RS256", kid: KID },
				{ sub: "user", email: "user@example.com", exp: 1000000000, aud: "test-aud-tag" },
				validPrivateKey,
			);
			const app = createJwtTestApp();
			const res = await app.request(
				new Request("http://localhost/control/dashboard", {
					headers: { "CF-Access-Jwt-Assertion": token },
				}),
				undefined,
				prodEnv,
			);
			expect(res.status).toBe(401);
		});

		it("rejects token with no exp claim", async () => {
			_injectJwksForTest(new Map([[KID, validPublicKey]]));
			const token = await signJwt(
				{ alg: "RS256", kid: KID },
				{ sub: "user", email: "user@example.com", aud: "test-aud-tag" },
				validPrivateKey,
			);
			const app = createJwtTestApp();
			const res = await app.request(
				new Request("http://localhost/control/dashboard", {
					headers: { "CF-Access-Jwt-Assertion": token },
				}),
				undefined,
				prodEnv,
			);
			expect(res.status).toBe(401);
		});

		it("rejects token missing both sub and email (no identity)", async () => {
			_injectJwksForTest(new Map([[KID, validPublicKey]]));
			const token = await signJwt(
				{ alg: "RS256", kid: KID },
				{ exp: Math.floor(Date.now() / 1000) + 3600, aud: "test-aud-tag" },
				validPrivateKey,
			);
			const app = createJwtTestApp();
			const res = await app.request(
				new Request("http://localhost/control/dashboard", {
					headers: { "CF-Access-Jwt-Assertion": token },
				}),
				undefined,
				prodEnv,
			);
			expect(res.status).toBe(401);
		});
	});

	describe("Audience mismatch", () => {
		it("rejects token with wrong aud string", async () => {
			_injectJwksForTest(new Map([[KID, validPublicKey]]));
			const token = await signJwt(
				{ alg: "RS256", kid: KID },
				{
					sub: "user",
					email: "user@example.com",
					exp: Math.floor(Date.now() / 1000) + 3600,
					aud: "wrong-audience",
				},
				validPrivateKey,
			);
			const app = createJwtTestApp();
			const res = await app.request(
				new Request("http://localhost/control/dashboard", {
					headers: { "CF-Access-Jwt-Assertion": token },
				}),
				undefined,
				prodEnv,
			);
			expect(res.status).toBe(401);
		});

		it("rejects token with wrong aud array", async () => {
			_injectJwksForTest(new Map([[KID, validPublicKey]]));
			const token = await signJwt(
				{ alg: "RS256", kid: KID },
				{
					sub: "user",
					exp: Math.floor(Date.now() / 1000) + 3600,
					aud: ["other-app-1", "other-app-2"],
				},
				validPrivateKey,
			);
			const app = createJwtTestApp();
			const res = await app.request(
				new Request("http://localhost/control/dashboard", {
					headers: { "CF-Access-Jwt-Assertion": token },
				}),
				undefined,
				prodEnv,
			);
			expect(res.status).toBe(401);
		});
	});

	describe("Signature attacks", () => {
		it("rejects token signed with a different key", async () => {
			const attackerKp = await generateTestKeyPair();
			// Inject the LEGITIMATE key, but sign with the attacker's key
			_injectJwksForTest(new Map([[KID, validPublicKey]]));
			const token = await signJwt(
				{ alg: "RS256", kid: KID },
				{
					sub: "attacker",
					email: "attacker@evil.com",
					exp: Math.floor(Date.now() / 1000) + 3600,
					aud: "test-aud-tag",
				},
				attackerKp.privateKey,
			);
			const app = createJwtTestApp();
			const res = await app.request(
				new Request("http://localhost/control/dashboard", {
					headers: { "CF-Access-Jwt-Assertion": token },
				}),
				undefined,
				prodEnv,
			);
			expect(res.status).toBe(401);
		});

		it("rejects token with kid not in JWKS", async () => {
			_injectJwksForTest(new Map([[KID, validPublicKey]]));
			const token = await signJwt(
				{ alg: "RS256", kid: "unknown-kid-999" },
				{
					sub: "user",
					exp: Math.floor(Date.now() / 1000) + 3600,
					aud: "test-aud-tag",
				},
				validPrivateKey,
			);
			const app = createJwtTestApp();
			const res = await app.request(
				new Request("http://localhost/control/dashboard", {
					headers: { "CF-Access-Jwt-Assertion": token },
				}),
				undefined,
				prodEnv,
			);
			// Token is rejected — 401 (kid not found after JWKS refresh) or 500 (JWKS fetch
			// fails in test env due to no real CF Access endpoint). Either way, not 200.
			expect(res.status).not.toBe(200);
			expect([401, 500]).toContain(res.status);
		});
	});

	describe("Malformed token strings", () => {
		it("rejects empty token", async () => {
			const app = createJwtTestApp();
			const res = await app.request(
				new Request("http://localhost/control/dashboard", {
					headers: { "CF-Access-Jwt-Assertion": "" },
				}),
				undefined,
				prodEnv,
			);
			// Empty header treated same as missing — depends on middleware check
			expect(res.status).toBe(401);
		});

		it("rejects token with only 2 parts", async () => {
			const app = createJwtTestApp();
			const res = await app.request(
				new Request("http://localhost/control/dashboard", {
					headers: { "CF-Access-Jwt-Assertion": "part1.part2" },
				}),
				undefined,
				prodEnv,
			);
			expect(res.status).toBe(401);
		});

		it("rejects token with 4 parts", async () => {
			const app = createJwtTestApp();
			const res = await app.request(
				new Request("http://localhost/control/dashboard", {
					headers: { "CF-Access-Jwt-Assertion": "a.b.c.d" },
				}),
				undefined,
				prodEnv,
			);
			expect(res.status).toBe(401);
		});

		it("rejects token with invalid base64 header", async () => {
			const app = createJwtTestApp();
			const res = await app.request(
				new Request("http://localhost/control/dashboard", {
					headers: { "CF-Access-Jwt-Assertion": "not@valid@b64.payload.signature" },
				}),
				undefined,
				prodEnv,
			);
			expect(res.status).toBe(401);
		});

		it("rejects missing CF-Access-Jwt-Assertion header in production", async () => {
			const app = createJwtTestApp();
			const res = await app.request(
				new Request("http://localhost/control/dashboard"),
				undefined,
				prodEnv,
			);
			expect(res.status).toBe(401);
		});
	});

	describe("Valid token accepted", () => {
		it("accepts correctly signed token with all claims", async () => {
			_injectJwksForTest(new Map([[KID, validPublicKey]]));
			const token = await signJwt(
				{ alg: "RS256", kid: KID },
				{
					sub: "user-123",
					email: "user@example.com",
					exp: Math.floor(Date.now() / 1000) + 3600,
					aud: "test-aud-tag",
					iss: "https://<redacted-domain>.cloudflareaccess.com",
				},
				validPrivateKey,
			);
			const app = createJwtTestApp();
			const res = await app.request(
				new Request("http://localhost/control/dashboard", {
					headers: { "CF-Access-Jwt-Assertion": token },
				}),
				undefined,
				prodEnv,
			);
			expect(res.status).toBe(200);
			const body = await res.json();
			expect(body).toHaveProperty("user", "user-123");
		});

		it("accepts token with aud as array containing expected value", async () => {
			_injectJwksForTest(new Map([[KID, validPublicKey]]));
			const token = await signJwt(
				{ alg: "RS256", kid: KID },
				{
					sub: "user-456",
					email: "user@example.com",
					exp: Math.floor(Date.now() / 1000) + 3600,
					aud: ["other-app", "test-aud-tag"],
					iss: "https://<redacted-domain>.cloudflareaccess.com",
				},
				validPrivateKey,
			);
			const app = createJwtTestApp();
			const res = await app.request(
				new Request("http://localhost/control/dashboard", {
					headers: { "CF-Access-Jwt-Assertion": token },
				}),
				undefined,
				prodEnv,
			);
			expect(res.status).toBe(200);
		});
	});

	describe("Development mode bypass", () => {
		it("bypasses JWT validation in development mode", async () => {
			const devEnv = { ...prodEnv, ENVIRONMENT: "development" } as unknown as Env;
			const app = createJwtTestApp();
			const res = await app.request(
				new Request("http://localhost/control/dashboard"),
				undefined,
				devEnv,
			);
			expect(res.status).toBe(200);
			const body = await res.json();
			expect(body).toHaveProperty("user", "dev-user");
		});
	});
});
