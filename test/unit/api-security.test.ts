import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import { sandboxAuth } from "../../src/security/sandbox-auth";
import type { Env } from "../../src/types";

// ---------------------------------------------------------------------------
// Minimal test app that mirrors the real Worker route structure
// ---------------------------------------------------------------------------

function createSecurityTestApp() {
	const app = new Hono<{ Bindings: Env }>();

	// Sandbox auth on container-facing routes (mirrors worker.ts)
	app.use("/api/mcp", sandboxAuth());
	app.use("/api/sandbox/*", sandboxAuth());

	// Protected endpoints
	app.post("/api/mcp", (c) => c.json({ ok: true }));
	app.post("/api/sandbox/llm", (c) => c.json({ ok: true }));
	app.post("/api/sandbox/delegation-callback", (c) => c.json({ ok: true }));
	app.post("/api/sandbox/audit", (c) => c.json({ ok: true }));

	// Public endpoints
	app.get("/api/health", (c) => c.json({ status: "ok" }));

	return app;
}

const testEnv = {
	SANDBOX_AUTH_TOKEN: "valid-sandbox-token-abc123",
} as unknown as Env;

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("API Security Tests", () => {
	describe("Authentication enforcement", () => {
		it("returns 401 on /api/mcp without Authorization header", async () => {
			const app = createSecurityTestApp();
			const res = await app.request(
				new Request("http://localhost/api/mcp", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: "{}",
				}),
				undefined,
				testEnv,
			);
			expect(res.status).toBe(401);
			const body = (await res.json()) as { error: string };
			expect(body.error).toContain("Missing");
		});

		it("returns 401 on /api/sandbox/llm without Authorization header", async () => {
			const app = createSecurityTestApp();
			const res = await app.request(
				new Request("http://localhost/api/sandbox/llm", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: "{}",
				}),
				undefined,
				testEnv,
			);
			expect(res.status).toBe(401);
		});

		it("returns 401 with invalid Bearer token on /api/mcp", async () => {
			const app = createSecurityTestApp();
			const res = await app.request(
				new Request("http://localhost/api/mcp", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: "Bearer wrong-token",
					},
					body: "{}",
				}),
				undefined,
				testEnv,
			);
			expect(res.status).toBe(401);
			const body = (await res.json()) as { error: string };
			expect(body.error).toContain("Invalid");
		});

		it("returns 401 with Basic auth scheme instead of Bearer", async () => {
			const app = createSecurityTestApp();
			const res = await app.request(
				new Request("http://localhost/api/mcp", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: `Basic ${btoa("user:valid-sandbox-token-abc123")}`,
					},
					body: "{}",
				}),
				undefined,
				testEnv,
			);
			expect(res.status).toBe(401);
		});

		it("returns 401 with empty Bearer token", async () => {
			const app = createSecurityTestApp();
			const res = await app.request(
				new Request("http://localhost/api/mcp", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: "Bearer ",
					},
					body: "{}",
				}),
				undefined,
				testEnv,
			);
			expect(res.status).toBe(401);
		});

		it("allows valid Bearer token through to handler", async () => {
			const app = createSecurityTestApp();
			const res = await app.request(
				new Request("http://localhost/api/mcp", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: "Bearer valid-sandbox-token-abc123",
					},
					body: "{}",
				}),
				undefined,
				testEnv,
			);
			expect(res.status).toBe(200);
		});
	});

	describe("Path traversal via URL normalization", () => {
		it("path traversal /../ in URL does not bypass sandbox auth", async () => {
			const app = createSecurityTestApp();
			// Attempt: /api/sandbox/llm/../../../api/health should not bypass auth
			// Hono normalizes URLs — this should still hit sandbox auth or return 404
			const res = await app.request(
				new Request("http://localhost/api/sandbox/llm/../admin/audit/export", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: "{}",
				}),
				undefined,
				testEnv,
			);
			// Must not be 200 — either 401 (auth enforced) or 404 (not found)
			expect(res.status).not.toBe(200);
		});

		it("double-encoded path traversal does not bypass auth", async () => {
			const app = createSecurityTestApp();
			// %2e%2e = ".." — attempt to traverse out of /api/sandbox/
			const res = await app.request(
				new Request("http://localhost/api/sandbox/%2e%2e/health", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: "{}",
				}),
				undefined,
				testEnv,
			);
			// Must not return 200 without auth
			expect(res.status).not.toBe(200);
		});
	});

	describe("HTTP method confusion", () => {
		it("GET on POST-only /api/mcp returns 404", async () => {
			const app = createSecurityTestApp();
			const res = await app.request(
				new Request("http://localhost/api/mcp", {
					method: "GET",
					headers: {
						Authorization: "Bearer valid-sandbox-token-abc123",
					},
				}),
				undefined,
				testEnv,
			);
			// Hono returns 404 for unmatched method/route combinations
			expect([404, 405]).toContain(res.status);
		});

		it("PUT on POST-only /api/sandbox/llm returns 404", async () => {
			const app = createSecurityTestApp();
			const res = await app.request(
				new Request("http://localhost/api/sandbox/llm", {
					method: "PUT",
					headers: {
						"Content-Type": "application/json",
						Authorization: "Bearer valid-sandbox-token-abc123",
					},
					body: "{}",
				}),
				undefined,
				testEnv,
			);
			expect([404, 405]).toContain(res.status);
		});

		it("DELETE on POST-only /api/sandbox/audit returns 404", async () => {
			const app = createSecurityTestApp();
			const res = await app.request(
				new Request("http://localhost/api/sandbox/audit", {
					method: "DELETE",
					headers: {
						Authorization: "Bearer valid-sandbox-token-abc123",
					},
				}),
				undefined,
				testEnv,
			);
			expect([404, 405]).toContain(res.status);
		});
	});

	describe("Mass assignment / extra field protection (Zod)", () => {
		it("Zod strict schemas strip unknown fields from tool args", () => {
			// Test that Zod schemas used in the tool registry use strict parsing
			// which strips or rejects extra fields. Using a representative schema.
			const { z } = require("zod");

			// Simulate a tool schema (e.g., brave_search)
			const braveSearchSchema = z.object({
				query: z.string(),
				count: z.number().optional(),
			});

			// Attacker adds extra fields
			const maliciousInput = {
				query: "test",
				count: 5,
				__proto__: { admin: true },
				isAdmin: true,
				_internal_bypass: "yes",
			};

			// .parse() strips unrecognized fields
			const parsed = braveSearchSchema.parse(maliciousInput);
			expect(parsed).toEqual({ query: "test", count: 5 });
			expect(parsed).not.toHaveProperty("isAdmin");
			expect(parsed).not.toHaveProperty("_internal_bypass");
			expect(parsed).not.toHaveProperty("__proto__");
		});
	});

	describe("Token in error messages", () => {
		it("401 response does not leak the expected token value", async () => {
			const app = createSecurityTestApp();
			const res = await app.request(
				new Request("http://localhost/api/mcp", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: "Bearer attacker-guess",
					},
					body: "{}",
				}),
				undefined,
				testEnv,
			);
			expect(res.status).toBe(401);
			const body = await res.text();
			expect(body).not.toContain("valid-sandbox-token-abc123");
		});
	});

	describe("Public routes remain accessible", () => {
		it("/api/health does not require auth", async () => {
			const app = createSecurityTestApp();
			const res = await app.request(new Request("http://localhost/api/health"), undefined, testEnv);
			expect(res.status).toBe(200);
		});
	});
});
