import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { AiBinding, VectorizeBinding } from "../../src/memory/embeddings";
import { DuplicateEntryError, MemoryQuotaError } from "../../src/memory/errors";
import {
	computeContentHash,
	indexEntry,
	indexR2Files,
	listR2MemoryFiles,
	parseMarkdownFile,
	readR2File,
	scrubContent,
} from "../../src/memory/indexer";

// Helper to clear memory tables between tests
async function clearMemoryTables(): Promise<void> {
	await env.DB.prepare("DELETE FROM memory_entries").run();
	await env.DB.prepare(
		"UPDATE memory_stats SET entry_count = 0, total_bytes = 0 WHERE source IN ('openclaw', 'claude-code')",
	).run();
}

describe("Memory Indexer", () => {
	describe("parseMarkdownFile", () => {
		it("extracts title from first heading", () => {
			const result = parseMarkdownFile("test.md", "# My Title\n\nSome content here.");
			expect(result.title).toBe("My Title");
			expect(result.content).toBe("Some content here.");
		});

		it("extracts title from ## heading", () => {
			const result = parseMarkdownFile("test.md", "## Sub Title\n\nBody text.");
			expect(result.title).toBe("Sub Title");
			expect(result.content).toBe("Body text.");
		});

		it("uses filename as title when no heading present", () => {
			const result = parseMarkdownFile("notes/daily.md", "Just some plain text.");
			expect(result.title).toBe("notes/daily.md");
			expect(result.content).toBe("Just some plain text.");
		});

		it("handles empty content", () => {
			const result = parseMarkdownFile("empty.md", "");
			expect(result.title).toBe("empty.md");
			expect(result.content).toBe("");
		});

		it("handles whitespace-only content", () => {
			const result = parseMarkdownFile("blank.md", "   \n  \n  ");
			expect(result.title).toBe("blank.md");
			expect(result.content).toBe("");
		});

		it("preserves filePath in result", () => {
			const result = parseMarkdownFile("memory/2026/daily.md", "# Day\nNotes");
			expect(result.filePath).toBe("memory/2026/daily.md");
		});

		it("handles heading with no content after it", () => {
			const result = parseMarkdownFile("solo.md", "# Title Only");
			expect(result.title).toBe("Title Only");
			// Content falls back to the full trimmed text since lines after heading are empty
			expect(result.content).toBe("# Title Only");
		});
	});

	describe("computeContentHash", () => {
		it("returns a 64-character hex string", async () => {
			const hash = await computeContentHash("hello world");
			expect(hash).toHaveLength(64);
			expect(hash).toMatch(/^[0-9a-f]+$/);
		});

		it("returns same hash for same content", async () => {
			const hash1 = await computeContentHash("identical content");
			const hash2 = await computeContentHash("identical content");
			expect(hash1).toBe(hash2);
		});

		it("returns different hash for different content", async () => {
			const hash1 = await computeContentHash("content a");
			const hash2 = await computeContentHash("content b");
			expect(hash1).not.toBe(hash2);
		});
	});

	describe("scrubContent", () => {
		it("scrubs credential patterns", () => {
			const result = scrubContent("My key is sk-abc123456789012345678901234567890123456789012");
			expect(result).not.toContain("sk-abc");
		});

		it("scrubs PII patterns (SSN)", () => {
			const result = scrubContent("SSN: 123-45-6789");
			expect(result).toContain("[PII_REDACTED]");
		});

		it("passes through clean text unchanged", () => {
			const clean = "This is a normal note about project planning.";
			const result = scrubContent(clean);
			expect(result).toBe(clean);
		});
	});

	describe("indexEntry", () => {
		beforeEach(async () => {
			await clearMemoryTables();
		});

		it("inserts a memory entry into D1", async () => {
			const id = await indexEntry(env.DB, {
				source: "openclaw",
				title: "Test Entry",
				content: "This is test content for memory indexing.",
				filePath: "memory/test.md",
				sourceModified: "2026-03-22T00:00:00Z",
			});

			expect(id).toBeTruthy();

			const row = await env.DB.prepare("SELECT * FROM memory_entries WHERE id = ?")
				.bind(id)
				.first();
			expect(row).toBeTruthy();
			expect(row?.source).toBe("openclaw");
			expect(row?.title).toBe("Test Entry");
		});

		it("computes and stores content_hash", async () => {
			const content = "Unique content for hash test.";
			const id = await indexEntry(env.DB, {
				source: "claude-code",
				title: "Hash Test",
				content,
				filePath: null,
				sourceModified: null,
			});

			const row = await env.DB.prepare("SELECT content_hash FROM memory_entries WHERE id = ?")
				.bind(id)
				.first<{ content_hash: string }>();
			expect(row?.content_hash).toHaveLength(64);
		});

		it("throws DuplicateEntryError for duplicate content", async () => {
			const content = "Duplicate content for dedup test.";
			await indexEntry(env.DB, {
				source: "openclaw",
				title: "First",
				content,
				filePath: null,
				sourceModified: null,
			});

			await expect(
				indexEntry(env.DB, {
					source: "openclaw",
					title: "Second",
					content,
					filePath: null,
					sourceModified: null,
				}),
			).rejects.toThrow(DuplicateEntryError);
		});

		it("throws MemoryQuotaError for oversized entries", async () => {
			const oversized = "x".repeat(300 * 1024); // > 256KB
			await expect(
				indexEntry(env.DB, {
					source: "openclaw",
					title: "Big",
					content: oversized,
					filePath: null,
					sourceModified: null,
				}),
			).rejects.toThrow(MemoryQuotaError);
		});

		it("scrubs credentials from content before storing", async () => {
			// Use a key that matches the credential pattern: sk-[a-zA-Z0-9]{32,}
			const id = await indexEntry(env.DB, {
				source: "openclaw",
				title: "Cred Test",
				content: "API key: sk-abcdefghijklmnopqrstuvwxyz1234567890ABCDEF",
				filePath: null,
				sourceModified: null,
			});

			const row = await env.DB.prepare("SELECT content FROM memory_entries WHERE id = ?")
				.bind(id)
				.first<{ content: string }>();
			expect(row?.content).not.toContain("sk-abcdefghijklmnopqrstuvwxyz");
		});

		it("updates memory_stats after indexing", async () => {
			await indexEntry(env.DB, {
				source: "openclaw",
				title: "Stats Test",
				content: "Content for stats verification.",
				filePath: null,
				sourceModified: null,
			});

			const stats = await env.DB.prepare("SELECT * FROM memory_stats WHERE source = ?")
				.bind("openclaw")
				.first<{ entry_count: number; total_bytes: number }>();
			expect(stats?.entry_count).toBe(1);
			expect(stats?.total_bytes).toBeGreaterThan(0);
		});

		it("throws on empty content after scrubbing", async () => {
			await expect(
				indexEntry(env.DB, {
					source: "openclaw",
					title: "Empty",
					content: "   ",
					filePath: null,
					sourceModified: null,
				}),
			).rejects.toThrow();
		});
	});

	describe("listR2MemoryFiles", () => {
		it("lists markdown files from R2", async () => {
			await env.R2_SESSIONS.put("memory/daily/2026-03-22.md", "# Daily Log\nTest");
			await env.R2_SESSIONS.put("memory/MEMORY.md", "# Memory\nTest");
			await env.R2_SESSIONS.put("memory/data.json", '{"not": "markdown"}');

			const files = await listR2MemoryFiles(env.R2_SESSIONS, "memory/");
			const mdFiles = files.filter((f) => f.key.endsWith(".md"));
			expect(mdFiles.length).toBeGreaterThanOrEqual(2);
		});

		it("returns empty array when prefix has no files", async () => {
			const files = await listR2MemoryFiles(env.R2_SESSIONS, "nonexistent-prefix-abc/");
			expect(files).toHaveLength(0);
		});
	});

	describe("readR2File", () => {
		it("reads file content from R2", async () => {
			await env.R2_SESSIONS.put("memory/test-read.md", "# Test\nContent here");
			const content = await readR2File(env.R2_SESSIONS, "memory/test-read.md");
			expect(content).toBe("# Test\nContent here");
		});

		it("returns null for non-existent files", async () => {
			const content = await readR2File(env.R2_SESSIONS, "memory/does-not-exist-xyz.md");
			expect(content).toBeNull();
		});
	});

	describe("indexR2Files", () => {
		beforeEach(async () => {
			await clearMemoryTables();
		});

		it("indexes R2 markdown files into D1", async () => {
			await env.R2_SESSIONS.put(
				"memidx/index-test.md",
				"# Index Test\nThis is content for indexing.",
			);

			const result = await indexR2Files(env.DB, env.R2_SESSIONS, "memidx/", "openclaw");
			expect(result.indexed).toBeGreaterThanOrEqual(1);
			expect(result.errors).toBe(0);
		});

		it("skips empty files", async () => {
			await env.R2_SESSIONS.put("memidx-empty/empty-index.md", "");

			const result = await indexR2Files(env.DB, env.R2_SESSIONS, "memidx-empty/", "openclaw");
			expect(result.skipped).toBeGreaterThanOrEqual(1);
		});

		it("skips duplicate entries on re-index", async () => {
			await env.R2_SESSIONS.put(
				"memidx-dedup/dedup-test.md",
				"# Dedup Test\nThis content should only be indexed once.",
			);

			const first = await indexR2Files(env.DB, env.R2_SESSIONS, "memidx-dedup/", "openclaw");
			const second = await indexR2Files(env.DB, env.R2_SESSIONS, "memidx-dedup/", "openclaw");

			expect(first.indexed).toBeGreaterThanOrEqual(1);
			expect(second.skipped).toBeGreaterThanOrEqual(1);
		});
	});

	describe("indexEntry — embedding integration", () => {
		beforeEach(async () => {
			await clearMemoryTables();
		});

		function createMockAi(embeddings: number[][] = [[0.1, 0.2, 0.3]]): AiBinding {
			return {
				run: async (_model: string, _input: { text: string | string[] }) => ({
					data: embeddings,
				}),
			};
		}

		function createMockVectorize(): VectorizeBinding & { upserted: Array<{ id: string }> } {
			const upserted: Array<{ id: string }> = [];
			return {
				upserted,
				upsert: async (vectors) => {
					for (const v of vectors) upserted.push({ id: v.id });
					return { count: vectors.length };
				},
				query: async (_vector, options) => ({
					matches: [],
				}),
			};
		}

		it("generates and upserts embedding when AI + Vectorize provided", async () => {
			const mockAi = createMockAi();
			const mockVectorize = createMockVectorize();

			const id = await indexEntry(
				env.DB,
				{
					source: "openclaw",
					title: "Embedding Test",
					content: "Content that should get an embedding.",
					filePath: null,
					sourceModified: null,
				},
				mockAi,
				mockVectorize,
			);

			// D1 entry created
			const row = await env.DB.prepare("SELECT id FROM memory_entries WHERE id = ?")
				.bind(id)
				.first();
			expect(row).toBeTruthy();

			// Vectorize received the embedding
			expect(mockVectorize.upserted).toHaveLength(1);
			expect(mockVectorize.upserted[0]?.id).toBe(id);
		});

		it("succeeds without embedding when AI/Vectorize not provided", async () => {
			const id = await indexEntry(env.DB, {
				source: "openclaw",
				title: "No Embedding",
				content: "Content indexed without embeddings.",
				filePath: null,
				sourceModified: null,
			});

			const row = await env.DB.prepare("SELECT id FROM memory_entries WHERE id = ?")
				.bind(id)
				.first();
			expect(row).toBeTruthy();
		});

		it("succeeds even when embedding generation fails", async () => {
			const failingAi: AiBinding = {
				run: async () => {
					throw new Error("AI service unavailable");
				},
			};
			const mockVectorize = createMockVectorize();

			const id = await indexEntry(
				env.DB,
				{
					source: "openclaw",
					title: "Failing AI",
					content: "D1 write should succeed despite embedding failure.",
					filePath: null,
					sourceModified: null,
				},
				failingAi,
				mockVectorize,
			);

			// D1 entry still created
			const row = await env.DB.prepare("SELECT id FROM memory_entries WHERE id = ?")
				.bind(id)
				.first();
			expect(row).toBeTruthy();

			// Vectorize NOT called (AI failed before upsert)
			expect(mockVectorize.upserted).toHaveLength(0);
		});

		it("stores category column when provided", async () => {
			const id = await indexEntry(env.DB, {
				source: "openclaw",
				title: "Category Test",
				content: "Entry with explicit briefing category.",
				filePath: null,
				sourceModified: null,
				category: "briefing",
			});

			const row = await env.DB.prepare("SELECT category FROM memory_entries WHERE id = ?")
				.bind(id)
				.first<{ category: string }>();
			expect(row?.category).toBe("briefing");
		});

		it("defaults category to 'project' when not provided", async () => {
			const id = await indexEntry(env.DB, {
				source: "openclaw",
				title: "Default Category",
				content: "Entry without explicit category.",
				filePath: null,
				sourceModified: null,
			});

			const row = await env.DB.prepare("SELECT category FROM memory_entries WHERE id = ?")
				.bind(id)
				.first<{ category: string }>();
			expect(row?.category).toBe("project");
		});
	});

	describe("indexR2Files — embedding passthrough", () => {
		beforeEach(async () => {
			await clearMemoryTables();
		});

		it("passes AI + Vectorize bindings through to indexEntry", async () => {
			const upserted: string[] = [];
			const mockAi: AiBinding = {
				run: async () => ({ data: [[0.1, 0.2]] }),
			};
			const mockVectorize: VectorizeBinding = {
				upsert: async (vectors) => {
					for (const v of vectors) upserted.push(v.id);
					return { count: vectors.length };
				},
				query: async () => ({ matches: [] }),
			};

			await env.R2_SESSIONS.put(
				"memidx-embed/test.md",
				"# Embed Test\nContent for embedding passthrough.",
			);

			const result = await indexR2Files(
				env.DB,
				env.R2_SESSIONS,
				"memidx-embed/",
				"openclaw",
				mockAi,
				mockVectorize,
			);

			expect(result.indexed).toBeGreaterThanOrEqual(1);
			expect(upserted.length).toBeGreaterThanOrEqual(1);
		});
	});
});
