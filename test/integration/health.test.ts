import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

describe("GET /api/health", () => {
	it("should return 200 with status ok", async () => {
		const response = await SELF.fetch("https://worker.test/api/health");
		expect(response.status).toBe(200);

		const body = (await response.json()) as {
			status: string;
			version: string;
			environment: string;
			uptime_seconds: number;
			timestamp: string;
		};
		expect(body.status).toBe("ok");
		expect(body.version).toBeTruthy();
		expect(body.environment).toBeTruthy();
		expect(body.uptime_seconds).toBeGreaterThanOrEqual(0);
		expect(body.timestamp).toBeTruthy();
	});

	it("should include X-Request-Id header", async () => {
		const response = await SELF.fetch("https://worker.test/api/health");
		expect(response.headers.get("X-Request-Id")).toBeTruthy();
	});
});

describe("Wave 2 routes — auth enforcement", () => {
	it("POST /api/mcp without auth should return 401", async () => {
		const response = await SELF.fetch("https://worker.test/api/mcp", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({}),
		});
		expect(response.status).toBe(401);
		const body = (await response.json()) as { error: string };
		expect(body.error).toContain("Authorization");
	});

	it("POST /api/sandbox/llm without auth should return 401", async () => {
		const response = await SELF.fetch("https://worker.test/api/sandbox/llm", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({}),
		});
		expect(response.status).toBe(401);
	});

	it("POST /api/telegram/webhook does not use sandbox Bearer auth", async () => {
		const response = await SELF.fetch("https://worker.test/api/telegram/webhook", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({}),
		});
		// Telegram webhook uses its own secret check (X-Telegram-Bot-Api-Secret-Token),
		// NOT sandbox Bearer auth. The sandbox auth 401 has a specific error body.
		if (response.status === 401) {
			const body = (await response.json()) as { error?: string };
			expect(body.error).not.toContain("Authorization");
		}
		// Either passes (non-401 response) or 401 from Telegram secret check (not sandbox auth)
	});
});
