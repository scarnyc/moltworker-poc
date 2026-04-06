import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { SECURITY_HEADERS, securityHeaders } from "../../src/middleware/security-headers";

function createTestApp() {
	const app = new Hono();

	// Match board and control browser-facing routes
	app.use("/board/*", securityHeaders());
	app.use("/board", securityHeaders());
	app.use("/control/*", securityHeaders());

	app.get("/board", (c) => c.html("<h1>Board</h1>"));
	app.get("/board/api/tasks", (c) => c.json({ tasks: [] }));
	app.get("/control/dashboard", (c) => c.html("<h1>Control</h1>"));
	app.get("/api/health", (c) => c.json({ status: "ok" }));

	return app;
}

describe("Security Headers Middleware", () => {
	it("exports the expected security headers", () => {
		expect(SECURITY_HEADERS["X-Frame-Options"]).toBe("DENY");
		expect(SECURITY_HEADERS["X-Content-Type-Options"]).toBe("nosniff");
		expect(SECURITY_HEADERS["Referrer-Policy"]).toBe("strict-origin-when-cross-origin");
		expect(SECURITY_HEADERS["Content-Security-Policy"]).toContain("default-src 'self'");
		expect(SECURITY_HEADERS["Content-Security-Policy"]).toContain("script-src 'unsafe-inline'");
	});

	it("adds all security headers to board routes", async () => {
		const app = createTestApp();
		const res = await app.request(new Request("http://localhost/board"));
		for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
			expect(res.headers.get(key)).toBe(value);
		}
	});

	it("adds security headers to board API sub-routes", async () => {
		const app = createTestApp();
		const res = await app.request(new Request("http://localhost/board/api/tasks"));
		expect(res.headers.get("X-Frame-Options")).toBe("DENY");
		expect(res.headers.get("Content-Security-Policy")).toContain("default-src 'self'");
	});

	it("adds security headers to control routes", async () => {
		const app = createTestApp();
		const res = await app.request(new Request("http://localhost/control/dashboard"));
		expect(res.headers.get("X-Frame-Options")).toBe("DENY");
		expect(res.headers.get("Content-Security-Policy")).toContain("default-src 'self'");
		expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
	});

	it("does NOT add security headers to non-board/control routes", async () => {
		const app = createTestApp();
		const res = await app.request(new Request("http://localhost/api/health"));
		expect(res.headers.get("X-Frame-Options")).toBeNull();
		expect(res.headers.get("Content-Security-Policy")).toBeNull();
		expect(res.headers.get("X-Content-Type-Options")).toBeNull();
		expect(res.headers.get("Referrer-Policy")).toBeNull();
	});

	it("preserves original response status", async () => {
		const app = createTestApp();
		const res = await app.request(new Request("http://localhost/board"));
		expect(res.status).toBe(200);
	});

	it("includes CSP with unsafe-inline for script and style", () => {
		const csp = SECURITY_HEADERS["Content-Security-Policy"];
		expect(csp).toContain("script-src 'unsafe-inline'");
		expect(csp).toContain("style-src 'self' 'unsafe-inline'");
		expect(csp).toContain("img-src 'self' data:");
		expect(csp).toContain("connect-src 'self'");
	});

	it("middleware function returns a MiddlewareHandler", () => {
		const mw = securityHeaders();
		expect(typeof mw).toBe("function");
	});
});
