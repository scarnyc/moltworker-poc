import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AiBinding, VectorizeBinding } from "../../src/memory/embeddings";
import { indexEntry } from "../../src/memory/indexer";
import type { MemorySource } from "../../src/memory/schemas";
import {
	escapeFtsQuery,
	hybridSearch,
	reciprocalRankFusion,
	searchFts,
} from "../../src/memory/search";

// Helper to clear memory tables between tests
async function clearMemoryTables(): Promise<void> {
	await env.DB.prepare("DELETE FROM memory_entries").run();
	await env.DB.prepare(
		"UPDATE memory_stats SET entry_count = 0, total_bytes = 0 WHERE source IN ('openclaw', 'claude-code')",
	).run();
}

describe("Memory Search", () => {
	beforeEach(async () => {
		await clearMemoryTables();
	});

	describe("escapeFtsQuery", () => {
		it("wraps tokens in double quotes", () => {
			expect(escapeFtsQuery("hello world")).toBe('"hello" "world"');
		});

		it("escapes double quotes within tokens", () => {
			expect(escapeFtsQuery('say "hello"')).toBe('"say" """hello"""');
		});

		it("handles empty input", () => {
			expect(escapeFtsQuery("")).toBe('""');
		});

		it("handles single token", () => {
			expect(escapeFtsQuery("cloudflare")).toBe('"cloudflare"');
		});
	});

	describe("searchFts", () => {
		it("finds entries matching search query", async () => {
			await indexEntry(env.DB, {
				source: "openclaw",
				title: "Cloudflare Workers Setup",
				content: "Notes about deploying workers to cloudflare infrastructure.",
				filePath: "memory/workers.md",
				sourceModified: null,
			});

			const results = await searchFts(env.DB, "cloudflare workers", {
				limit: 10,
			});
			expect(results.length).toBeGreaterThanOrEqual(1);
			expect(results[0]?.title).toContain("Cloudflare");
		});

		it("filters by source when specified", async () => {
			await indexEntry(env.DB, {
				source: "openclaw",
				title: "OpenClaw Note",
				content: "This is from openclaw memory system.",
				filePath: null,
				sourceModified: null,
			});
			await indexEntry(env.DB, {
				source: "claude-code",
				title: "Claude Code Note",
				content: "This is from claude code memory system.",
				filePath: null,
				sourceModified: null,
			});

			const openclawResults = await searchFts(env.DB, "memory system", {
				limit: 10,
				source: "openclaw",
			});
			expect(openclawResults.every((r) => r.source === "openclaw")).toBe(true);
		});

		it("returns empty for no matches", async () => {
			const results = await searchFts(env.DB, "nonexistentxyzquery", { limit: 10 });
			expect(results).toHaveLength(0);
		});
	});

	describe("reciprocalRankFusion", () => {
		const makeEntry = (id: string, source: MemorySource = "openclaw") => ({
			source,
			title: `Entry ${id}`,
			content: `Content for ${id}`,
			filePath: null as string | null,
			indexedAt: "2026-03-22T00:00:00Z",
		});

		it("merges FTS and vector results", () => {
			const ftsResults = [
				{
					id: "a",
					source: "openclaw",
					title: "A",
					content: "Content A",
					file_path: null,
					indexed_at: "2026-03-22",
					rank: 1,
				},
				{
					id: "b",
					source: "openclaw",
					title: "B",
					content: "Content B",
					file_path: null,
					indexed_at: "2026-03-22",
					rank: 2,
				},
			];
			const vectorResults = [
				{ id: "b", score: 0.9 },
				{ id: "c", score: 0.8 },
			];
			const allEntries = new Map([
				["a", makeEntry("a")],
				["b", makeEntry("b")],
				["c", makeEntry("c")],
			]);

			const results = reciprocalRankFusion(ftsResults, vectorResults, allEntries, 10);
			// "b" appears in both lists so should rank highest
			expect(results[0]?.id).toBe("b");
			expect(results.length).toBe(3);
		});

		it("respects limit", () => {
			const ftsResults = [
				{
					id: "a",
					source: "openclaw",
					title: "A",
					content: "A",
					file_path: null,
					indexed_at: "2026-03-22",
					rank: 1,
				},
				{
					id: "b",
					source: "openclaw",
					title: "B",
					content: "B",
					file_path: null,
					indexed_at: "2026-03-22",
					rank: 2,
				},
			];
			const allEntries = new Map([
				["a", makeEntry("a")],
				["b", makeEntry("b")],
			]);

			const results = reciprocalRankFusion(ftsResults, [], allEntries, 1);
			expect(results).toHaveLength(1);
		});

		it("handles empty inputs", () => {
			const results = reciprocalRankFusion([], [], new Map(), 10);
			expect(results).toHaveLength(0);
		});

		it("handles FTS-only results", () => {
			const ftsResults = [
				{
					id: "a",
					source: "openclaw",
					title: "A",
					content: "A",
					file_path: null,
					indexed_at: "2026-03-22",
					rank: 1,
				},
			];
			const allEntries = new Map([["a", makeEntry("a")]]);

			const results = reciprocalRankFusion(ftsResults, [], allEntries, 10);
			expect(results).toHaveLength(1);
			expect(results[0]?.score).toBeGreaterThan(0);
		});

		it("handles vector-only results", () => {
			const vectorResults = [{ id: "a", score: 0.95 }];
			const allEntries = new Map([["a", makeEntry("a")]]);

			const results = reciprocalRankFusion([], vectorResults, allEntries, 10);
			expect(results).toHaveLength(1);
			expect(results[0]?.score).toBeGreaterThan(0);
		});

		it("cross-agent results include both sources", () => {
			const ftsResults = [
				{
					id: "oc",
					source: "openclaw",
					title: "OC",
					content: "OC",
					file_path: null,
					indexed_at: "2026-03-22",
					rank: 1,
				},
			];
			const vectorResults = [{ id: "cc", score: 0.9 }];
			const allEntries = new Map([
				["oc", makeEntry("oc", "openclaw")],
				["cc", makeEntry("cc", "claude-code")],
			]);

			const results = reciprocalRankFusion(ftsResults, vectorResults, allEntries, 10);
			const sources = results.map((r) => r.source);
			expect(sources).toContain("openclaw");
			expect(sources).toContain("claude-code");
		});
	});

	describe("hybridSearch", () => {
		it("returns FTS results when no AI/Vectorize bindings", async () => {
			await indexEntry(env.DB, {
				source: "openclaw",
				title: "Hybrid Test",
				content: "Content for hybrid search testing with cloudflare.",
				filePath: null,
				sourceModified: null,
			});

			const results = await hybridSearch(env.DB, {
				query: "hybrid cloudflare",
				limit: 5,
			});
			expect(results.length).toBeGreaterThanOrEqual(1);
		});

		it("falls back to FTS-only when Vectorize fails", async () => {
			await indexEntry(env.DB, {
				source: "openclaw",
				title: "Fallback Test",
				content: "Content for fallback testing scenario.",
				filePath: null,
				sourceModified: null,
			});

			const brokenAi: AiBinding = {
				run: vi.fn().mockRejectedValue(new Error("AI unavailable")),
			};
			const brokenVectorize: VectorizeBinding = {
				upsert: vi.fn(),
				query: vi.fn().mockRejectedValue(new Error("Vectorize down")),
			};

			const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
			const results = await hybridSearch(
				env.DB,
				{ query: "fallback testing", limit: 5 },
				brokenAi,
				brokenVectorize,
			);
			expect(results.length).toBeGreaterThanOrEqual(1);
			consoleSpy.mockRestore();
		});

		it("returns empty results for no matches", async () => {
			const results = await hybridSearch(env.DB, {
				query: "completelyrandomquerythatmatchesnothing",
				limit: 5,
			});
			expect(results).toHaveLength(0);
		});
	});
});
