import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

describe("Audit logging integration", () => {
	it("should log requests to /api/* endpoints", async () => {
		const response = await SELF.fetch("https://worker.test/api/health");
		expect(response.status).toBe(200);

		const row = await env.DB.prepare(
			"SELECT * FROM audit_log WHERE action = 'request' ORDER BY id DESC LIMIT 1",
		).first();

		expect(row).toBeTruthy();
		expect(row!.actor).toBe("worker");
		const details = JSON.parse(row!.details as string);
		expect(details.method).toBe("GET");
		expect(details.path).toBe("/api/health");
	});

	it("should include X-Request-Id header in response", async () => {
		const response = await SELF.fetch("https://worker.test/api/health");
		const requestId = response.headers.get("X-Request-Id");
		expect(requestId).toBeTruthy();
		expect(requestId).toMatch(
			/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
		);
	});
});
