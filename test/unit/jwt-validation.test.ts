import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

// Helper to create a fake JWT (no signature verification in Wave 1)
function createFakeJwt(payload: Record<string, unknown>): string {
	const header = btoa(JSON.stringify({ alg: "RS256", typ: "JWT" }));
	const body = btoa(JSON.stringify(payload))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=/g, "");
	return `${header}.${body}.fake-signature`;
}

describe("JWT Validation", () => {
	it("should bypass auth in development mode (no JWT header)", async () => {
		const res = await SELF.fetch("https://worker.test/api/health");
		expect(res.status).toBe(200);
	});

	it("should accept valid JWT with sub claim", async () => {
		const jwt = createFakeJwt({
			sub: "user-123",
			email: "test@example.com",
			exp: Math.floor(Date.now() / 1000) + 3600,
			iat: Math.floor(Date.now() / 1000),
			iss: "test",
			aud: "test",
		});
		const res = await SELF.fetch("https://worker.test/api/health", {
			headers: { "CF-Access-Jwt-Assertion": jwt },
		});
		expect(res.status).toBe(200);
	});

	it("should reject expired JWT", async () => {
		const jwt = createFakeJwt({
			sub: "user-123",
			email: "test@example.com",
			exp: Math.floor(Date.now() / 1000) - 3600, // expired 1 hour ago
			iat: Math.floor(Date.now() / 1000) - 7200,
			iss: "test",
			aud: "test",
		});
		const res = await SELF.fetch("https://worker.test/api/health", {
			headers: { "CF-Access-Jwt-Assertion": jwt },
		});
		expect(res.status).toBe(401);
	});

	it("should reject JWT missing exp claim", async () => {
		const jwt = createFakeJwt({
			sub: "user-123",
			email: "test@example.com",
			iat: Math.floor(Date.now() / 1000),
			iss: "test",
			aud: "test",
		});
		const res = await SELF.fetch("https://worker.test/api/health", {
			headers: { "CF-Access-Jwt-Assertion": jwt },
		});
		expect(res.status).toBe(401);
	});

	it("should reject JWT missing both sub and email", async () => {
		const jwt = createFakeJwt({
			exp: Math.floor(Date.now() / 1000) + 3600,
			iat: Math.floor(Date.now() / 1000),
			iss: "test",
			aud: "test",
		});
		const res = await SELF.fetch("https://worker.test/api/health", {
			headers: { "CF-Access-Jwt-Assertion": jwt },
		});
		expect(res.status).toBe(401);
	});

	it("should reject malformed JWT (not 3 parts)", async () => {
		const res = await SELF.fetch("https://worker.test/api/health", {
			headers: { "CF-Access-Jwt-Assertion": "not-a-jwt" },
		});
		expect(res.status).toBe(401);
	});

	it("should reject JWT with invalid base64 payload", async () => {
		const res = await SELF.fetch("https://worker.test/api/health", {
			headers: { "CF-Access-Jwt-Assertion": "header.!!!invalid!!!.signature" },
		});
		expect(res.status).toBe(401);
	});

	it("should return structured JSON error for auth failures", async () => {
		const res = await SELF.fetch("https://worker.test/api/health", {
			headers: { "CF-Access-Jwt-Assertion": "a.b" },
		});
		expect(res.status).toBe(401);
		const body = (await res.json()) as { error: string; request_id: string };
		expect(body.error).toBe("Authentication failed");
		expect(body.request_id).toBeTruthy();
	});
});
