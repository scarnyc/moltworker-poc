import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { sandboxAuth } from "../../src/security/sandbox-auth";
import type { Env } from "../../src/types";

function createTestApp() {
	const app = new Hono<{ Bindings: Env }>();

	// Protected route
	app.use("/api/sandbox/*", sandboxAuth());
	app.use("/api/mcp", sandboxAuth());

	app.post("/api/sandbox/llm", (c) => c.json({ ok: true }));
	app.post("/api/mcp", (c) => c.json({ ok: true }));

	// Unprotected route (for comparison)
	app.get("/api/health", (c) => c.json({ status: "ok" }));

	return app;
}

const testEnv = {
	SANDBOX_AUTH_TOKEN: "correct-sandbox-token",
} as unknown as Env;

describe("Sandbox Auth Middleware", () => {
	it("allows request with valid SANDBOX_AUTH_TOKEN", async () => {
		const app = createTestApp();
		const res = await app.request(
			new Request("http://localhost/api/sandbox/llm", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer correct-sandbox-token",
				},
				body: "{}",
			}),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(200);
	});

	it("rejects request with missing Authorization header", async () => {
		const app = createTestApp();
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

	it("rejects request with wrong token", async () => {
		const app = createTestApp();
		const res = await app.request(
			new Request("http://localhost/api/sandbox/llm", {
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
	});

	it("rejects request with non-Bearer auth scheme", async () => {
		const app = createTestApp();
		const res = await app.request(
			new Request("http://localhost/api/sandbox/llm", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Basic correct-sandbox-token",
				},
				body: "{}",
			}),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(401);
	});

	it("protects /api/mcp route", async () => {
		const app = createTestApp();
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
	});

	it("does NOT protect /api/health", async () => {
		const app = createTestApp();
		const res = await app.request(new Request("http://localhost/api/health"), undefined, testEnv);
		expect(res.status).toBe(200);
	});

	it("uses constant-time comparison to prevent timing attacks", async () => {
		// This is a design requirement test — verified by code review
		// The implementation MUST use crypto.subtle.timingSafeEqual or equivalent
		// We test indirectly: wrong tokens of different lengths both return 401
		const app = createTestApp();

		const shortToken = await app.request(
			new Request("http://localhost/api/sandbox/llm", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer x",
				},
				body: "{}",
			}),
			undefined,
			testEnv,
		);

		const longToken = await app.request(
			new Request("http://localhost/api/sandbox/llm", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer x".repeat(100),
				},
				body: "{}",
			}),
			undefined,
			testEnv,
		);

		expect(shortToken.status).toBe(401);
		expect(longToken.status).toBe(401);
	});
});
