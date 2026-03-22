import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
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

		const row = await env.DB.prepare("SELECT * FROM audit_log WHERE request_id = ?")
			.bind("test-req-001")
			.first();

		expect(row).toBeTruthy();
		expect(row?.action).toBe("egress_call");
		expect(row?.actor).toBe("container");
	});

	it("should auto-populate timestamp", async () => {
		const logger = new AuditLogger(env.DB);
		await logger.log({
			request_id: "test-req-002",
			action: "llm_proxy",
			actor: "worker",
			details: "{}",
		});

		const row = await env.DB.prepare("SELECT timestamp FROM audit_log WHERE request_id = ?")
			.bind("test-req-002")
			.first<{ timestamp: string }>();

		expect(row?.timestamp).toBeTruthy();
	});

	describe("log() — throwing behavior", () => {
		it("should propagate errors from D1 failures", async () => {
			// Create a logger with a broken DB stub
			const brokenDb = {
				prepare: () => ({
					first: () => Promise.resolve(null),
					bind: () => ({
						run: () => Promise.reject(new Error("D1 write failed")),
					}),
				}),
				batch: () => Promise.reject(new Error("D1 batch failed")),
			} as unknown as D1Database;

			const logger = new AuditLogger(brokenDb);
			await expect(
				logger.log({
					request_id: "test-throw",
					action: "test",
					actor: "test",
					details: "{}",
				}),
			).rejects.toThrow("D1 batch failed");
		});
	});

	describe("fetchPrevHash fail-closed behavior", () => {
		it("throws when D1 SELECT fails instead of falling back to GENESIS", async () => {
			const brokenSelectDb = {
				prepare: () => ({
					first: () => Promise.reject(new Error("D1 SELECT error")),
					bind: () => ({
						run: () => Promise.resolve({ success: true }),
					}),
				}),
				batch: (stmts: unknown[]) => Promise.resolve(stmts.map(() => ({ success: true }))),
			} as unknown as D1Database;

			const logger = new AuditLogger(brokenSelectDb);
			await expect(
				logger.log({
					request_id: "test-fail-closed",
					action: "test",
					actor: "test",
					details: "{}",
				}),
			).rejects.toThrow("refusing to fork chain");
		});

		it("error message includes original D1 error context", async () => {
			const brokenSelectDb = {
				prepare: () => ({
					first: () => Promise.reject(new Error("SQLITE_IOERR")),
					bind: () => ({
						run: () => Promise.resolve({ success: true }),
					}),
				}),
				batch: (stmts: unknown[]) => Promise.resolve(stmts.map(() => ({ success: true }))),
			} as unknown as D1Database;

			const logger = new AuditLogger(brokenSelectDb);
			await expect(
				logger.log({
					request_id: "test-fail-closed-ctx",
					action: "test",
					actor: "test",
					details: "{}",
				}),
			).rejects.toThrow("SQLITE_IOERR");
		});
	});

	describe("logBestEffort() — non-throwing behavior", () => {
		it("should not throw on D1 failures", async () => {
			const brokenDb = {
				prepare: () => ({
					first: () => Promise.resolve(null),
					bind: () => ({
						run: () => Promise.reject(new Error("D1 write failed")),
					}),
				}),
				batch: () => Promise.reject(new Error("D1 batch failed")),
			} as unknown as D1Database;

			const logger = new AuditLogger(brokenDb);
			const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

			// Should not throw
			await logger.logBestEffort({
				request_id: "test-best-effort",
				action: "test",
				actor: "test",
				details: "{}",
			});

			expect(consoleSpy).toHaveBeenCalledWith(
				expect.stringContaining("AUDIT_LOG_FAILURE"),
				expect.any(String),
			);

			consoleSpy.mockRestore();
		});

		it("should still insert successfully when D1 is healthy", async () => {
			const logger = new AuditLogger(env.DB);
			await logger.logBestEffort({
				request_id: "test-best-effort-ok",
				action: "info_log",
				actor: "worker",
				details: "{}",
			});

			const row = await env.DB.prepare("SELECT * FROM audit_log WHERE request_id = ?")
				.bind("test-best-effort-ok")
				.first();

			expect(row).toBeTruthy();
			expect(row?.action).toBe("info_log");
		});
	});
});
