import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { memObserve, MemObserveSchema } from "../../src/tools/mem-observe";

// Helper to clear memory tables between tests
async function clearMemoryTables(): Promise<void> {
	await env.DB.prepare("DELETE FROM memory_entries").run();
	await env.DB.prepare(
		"UPDATE memory_stats SET entry_count = 0, total_bytes = 0 WHERE source IN ('openclaw', 'claude-code')",
	).run();
}

describe("mem_observe tool", () => {
	beforeEach(async () => {
		await clearMemoryTables();
	});

	describe("schema validation", () => {
		it("accepts valid input", () => {
			const result = MemObserveSchema.safeParse({
				title: "Session reflection",
				content: "Learned about memory architecture today.",
				category: "project",
			});
			expect(result.success).toBe(true);
		});

		it("rejects empty title", () => {
			const result = MemObserveSchema.safeParse({
				title: "",
				content: "Some content",
				category: "briefing",
			});
			expect(result.success).toBe(false);
		});

		it("rejects invalid category", () => {
			const result = MemObserveSchema.safeParse({
				title: "Test",
				content: "Some content",
				category: "invalid_category",
			});
			expect(result.success).toBe(false);
		});

		it("rejects title exceeding 200 chars", () => {
			const result = MemObserveSchema.safeParse({
				title: "x".repeat(201),
				content: "Some content",
				category: "chat",
			});
			expect(result.success).toBe(false);
		});

		it("rejects content exceeding 10000 chars", () => {
			const result = MemObserveSchema.safeParse({
				title: "Test",
				content: "x".repeat(10001),
				category: "briefing",
			});
			expect(result.success).toBe(false);
		});

		it("accepts all valid categories", () => {
			for (const category of ["briefing", "chat", "project", "principle"]) {
				const result = MemObserveSchema.safeParse({
					title: "Test",
					content: "Content",
					category,
				});
				expect(result.success, `Category "${category}" should be valid`).toBe(true);
			}
		});
	});

	describe("handler", () => {
		it("writes observation to D1 and returns id", async () => {
			const result = await memObserve(
				{
					title: "Daily briefing reflection",
					content: "Learned that Gmail API rate limits are per-user, not per-project.",
					category: "briefing",
				},
				env,
			);

			const parsed = JSON.parse(result.content);
			expect(parsed.status).toBe("observed");
			expect(parsed.id).toBeTruthy();
			expect(parsed.category).toBe("briefing");

			// Verify in D1
			const row = await env.DB.prepare("SELECT * FROM memory_entries WHERE id = ?")
				.bind(parsed.id)
				.first();
			expect(row).toBeTruthy();
			expect(row?.source).toBe("openclaw");
			expect(row?.category).toBe("briefing");
		});

		it("scrubs credentials from content before storing", async () => {
			const result = await memObserve(
				{
					title: "Credential test",
					content: "Found API key: sk-abcdefghijklmnopqrstuvwxyz1234567890ABCDEF in response.",
					category: "project",
				},
				env,
			);

			const parsed = JSON.parse(result.content);
			const row = await env.DB.prepare("SELECT content FROM memory_entries WHERE id = ?")
				.bind(parsed.id)
				.first<{ content: string }>();
			expect(row?.content).not.toContain("sk-abcdefghijklmnopqrstuvwxyz");
		});

		it("returns duplicate status for identical content", async () => {
			const args = {
				title: "Dedup test",
				content: "This exact content should only be stored once.",
				category: "chat" as const,
			};

			const first = await memObserve(args, env);
			const second = await memObserve(args, env);

			expect(JSON.parse(first.content).status).toBe("observed");
			expect(JSON.parse(second.content).status).toBe("duplicate");
		});

		it("succeeds for large content within Zod and memory caps", async () => {
			const result = await memObserve(
				{
					title: "Big entry",
					// 9999 chars is within Zod (10000) and memory cap (256KB)
					content: "x".repeat(9999),
					category: "project",
				},
				env,
			);

			const parsed = JSON.parse(result.content);
			expect(parsed.status).toBe("observed");
		});

		it("scrubs PII patterns from content before storing", async () => {
			const result = await memObserve(
				{
					title: "PII scrub test",
					content: "User's SSN is 123-45-6789 and phone is (555) 123-4567.",
					category: "chat",
				},
				env,
			);

			const parsed = JSON.parse(result.content);
			const row = await env.DB.prepare("SELECT content FROM memory_entries WHERE id = ?")
				.bind(parsed.id)
				.first<{ content: string }>();
			expect(row?.content).toContain("[PII_REDACTED]");
			expect(row?.content).not.toContain("123-45-6789");
		});

		it("stores correct source as openclaw", async () => {
			const result = await memObserve(
				{
					title: "Source check",
					content: "Verifying the source field is always openclaw.",
					category: "project",
				},
				env,
			);

			const parsed = JSON.parse(result.content);
			const row = await env.DB.prepare("SELECT source FROM memory_entries WHERE id = ?")
				.bind(parsed.id)
				.first<{ source: string }>();
			expect(row?.source).toBe("openclaw");
		});

		it("creates audit log entry", async () => {
			await memObserve(
				{
					title: "Audit test",
					content: "This observation should be audited.",
					category: "chat",
				},
				env,
			);

			const auditRow = await env.DB.prepare(
				"SELECT * FROM audit_log WHERE action = 'mem_observe' ORDER BY timestamp DESC LIMIT 1",
			).first();
			expect(auditRow).toBeTruthy();
			expect(auditRow?.actor).toBe("openclaw");
		});
	});
});
