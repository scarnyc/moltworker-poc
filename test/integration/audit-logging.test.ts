import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

describe("Audit logging integration", () => {
	it("health endpoint is not audited — public, high-frequency route", async () => {
		const response = await SELF.fetch("https://worker.test/api/health");
		expect(response.status).toBe(200);

		// Health endpoint intentionally omits auditMiddleware — only security-relevant
		// routes (MCP, admin) are audited to avoid noise from health probes
		const row = await env.DB.prepare(
			"SELECT * FROM audit_log WHERE action = 'request' ORDER BY id DESC LIMIT 1",
		).first();

		expect(row).toBeNull();
	});

	it("should include X-Request-Id header in response", async () => {
		const response = await SELF.fetch("https://worker.test/api/health");
		const requestId = response.headers.get("X-Request-Id");
		expect(requestId).toBeTruthy();
		expect(requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
	});
});
