import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { AuditLogger } from "../../src/services/audit-logger";

describe("AuditLogger", () => {
	it("should insert an audit entry into D1", async () => {
		const logger = new AuditLogger(env.DB);
		await logger.log({
			request_id: "test-req-001",
			action: "egress_call",
			actor: "container",
			details: JSON.stringify({
				url: "https://api.telegram.org/bot/sendMessage",
			}),
		});

		const row = await env.DB.prepare(
			"SELECT * FROM audit_log WHERE request_id = ?",
		)
			.bind("test-req-001")
			.first();

		expect(row).toBeTruthy();
		expect(row!.action).toBe("egress_call");
		expect(row!.actor).toBe("container");
	});

	it("should auto-populate timestamp", async () => {
		const logger = new AuditLogger(env.DB);
		await logger.log({
			request_id: "test-req-002",
			action: "llm_proxy",
			actor: "worker",
			details: "{}",
		});

		const row = await env.DB.prepare(
			"SELECT timestamp FROM audit_log WHERE request_id = ?",
		)
			.bind("test-req-002")
			.first<{ timestamp: string }>();

		expect(row?.timestamp).toBeTruthy();
	});
});
