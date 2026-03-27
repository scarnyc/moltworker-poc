import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { indexEntry } from "../../src/memory/indexer";
import { MemSearchSchema, memSearch, memSearchTool } from "../../src/tools/mem-search";

// Helper to clear memory tables between tests
async function clearMemoryTables(): Promise<void> {
	await env.DB.prepare("DELETE FROM memory_entries").run();
	await env.DB.prepare(
		"UPDATE memory_stats SET entry_count = 0, total_bytes = 0 WHERE source IN ('openclaw', 'claude-code')",
	).run();
}

describe("mem_search MCP tool", () => {
	beforeEach(async () => {
		await clearMemoryTables();
	});

	describe("tool definition", () => {
		it("has correct name", () => {
			expect(memSearchTool.name).toBe("mem_search");
		});

		it("has a description", () => {
			expect(memSearchTool.description).toBeTruthy();
			expect(memSearchTool.description.length).toBeGreaterThan(10);
		});

		it("does not require HITL", () => {
			expect(memSearchTool.requiresHitl).toBe(false);
		});

		it("has valid input schema", () => {
			const valid = MemSearchSchema.safeParse({ query: "test" });
			expect(valid.success).toBe(true);
		});

		it("rejects empty query", () => {
			const invalid = MemSearchSchema.safeParse({ query: "" });
			expect(invalid.success).toBe(false);
		});
	});

	describe("handler", () => {
		it("returns results as JSON content string", async () => {
			await indexEntry(env.DB, {
				source: "openclaw",
				title: "Search Tool Test",
				content: "Memory entry for testing the search tool handler.",
				filePath: null,
				sourceModified: null,
			});

			const result = await memSearch({ query: "search tool test" }, { DB: env.DB });
			expect(result.content).toBeTruthy();
			const parsed = JSON.parse(result.content);
			expect(parsed.results).toBeDefined();
			expect(parsed.results.length).toBeGreaterThanOrEqual(1);
		});

		it("returns empty results message when no matches", async () => {
			const result = await memSearch({ query: "nonexistentqueryfoobar" }, { DB: env.DB });
			const parsed = JSON.parse(result.content);
			expect(parsed.results).toHaveLength(0);
			expect(parsed.message).toContain("No matching");
		});

		it("truncates long content in results", async () => {
			const longContent = "a".repeat(5000);
			await indexEntry(env.DB, {
				source: "openclaw",
				title: "Long Content Test",
				content: `Some searchable keywords here. ${longContent}`,
				filePath: null,
				sourceModified: null,
			});

			const result = await memSearch({ query: "searchable keywords" }, { DB: env.DB });
			const parsed = JSON.parse(result.content);
			if (parsed.results.length > 0) {
				expect(parsed.results[0].content.length).toBeLessThanOrEqual(2000);
			}
		});

		it("excludes archived entries from results", async () => {
			// Insert an active entry
			await indexEntry(env.DB, {
				source: "openclaw",
				title: "Active memory about cloudflare",
				content: "This is an active memory entry about cloudflare workers.",
				filePath: null,
				sourceModified: null,
			});
			// Insert an entry, then archive it
			await indexEntry(env.DB, {
				source: "openclaw",
				title: "Archived memory about cloudflare",
				content: "This archived entry is about cloudflare workers too.",
				filePath: null,
				sourceModified: null,
			});
			await env.DB.prepare(
				"UPDATE memory_entries SET archived_at = datetime('now') WHERE title LIKE '%Archived%'",
			).run();

			const result = await memSearch({ query: "cloudflare workers" }, { DB: env.DB });
			const parsed = JSON.parse(result.content);
			const titles = parsed.results.map((r: { title: string }) => r.title);
			expect(titles).toContain("Active memory about cloudflare");
			expect(titles).not.toContain("Archived memory about cloudflare");
		});

		it("respects limit parameter", async () => {
			// Insert multiple entries
			for (let i = 0; i < 5; i++) {
				await indexEntry(env.DB, {
					source: "openclaw",
					title: `Limit Test Entry ${i}`,
					content: `Content for limit testing entry number ${i} about cloudflare workers.`,
					filePath: null,
					sourceModified: null,
				});
			}

			const result = await memSearch(
				{ query: "limit testing cloudflare", limit: 2 },
				{ DB: env.DB },
			);
			const parsed = JSON.parse(result.content);
			expect(parsed.results.length).toBeLessThanOrEqual(2);
		});
	});
});
