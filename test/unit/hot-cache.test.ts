import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { type HotCacheDeps, MEMORY_MD_KEY, updateMemoryHotCache } from "../../src/memory/hot-cache";
import { GEMINI_SUMMARIZATION_MODEL } from "../../src/routing/gemini-models";

// Helper to seed diary entries
async function seedDiaryEntry(
	db: D1Database,
	overrides: Partial<{
		id: string;
		source: string;
		category: string;
		title: string;
		content: string;
		contentHash: string;
		indexedAt: string;
	}> = {},
): Promise<string> {
	const id = overrides.id ?? crypto.randomUUID();
	const contentHash = overrides.contentHash ?? crypto.randomUUID();
	await db
		.prepare(
			"INSERT INTO memory_entries (id, source, category, title, content, content_hash, indexed_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
		)
		.bind(
			id,
			overrides.source ?? "openclaw",
			overrides.category ?? "briefing",
			overrides.title ?? "Test diary entry",
			overrides.content ?? "Content of the diary entry.",
			contentHash,
			overrides.indexedAt ?? new Date().toISOString(),
		)
		.run();
	return id;
}

async function clearMemoryTables(): Promise<void> {
	await env.DB.prepare("DELETE FROM memory_entries").run();
}

// Mock LLM that returns a fixed MEMORY.md
function createMockDeps(
	llmResponse = "# Memory\n\n## Principles\n\nNone yet.\n\n## Recent Sessions\n\nTest session.",
): HotCacheDeps {
	return {
		fetchLlm: async () =>
			new Response(
				JSON.stringify({
					candidates: [{ content: { parts: [{ text: llmResponse }] } }],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			),
	};
}

// Mock LLM that fails
function createFailingDeps(): HotCacheDeps {
	return {
		fetchLlm: async () => new Response("Internal Server Error", { status: 500 }),
	};
}

describe("Memory Hot Cache", () => {
	beforeEach(async () => {
		await clearMemoryTables();
		// Clean up any MEMORY.md from prior test
		try {
			await env.R2_WORKSPACE.delete(MEMORY_MD_KEY);
		} catch {
			/* may not exist */
		}
	});

	it("returns updated=false when no diary entries exist", async () => {
		const result = await updateMemoryHotCache(env, createMockDeps());
		expect(result.updated).toBe(false);
		expect(result.entriesProcessed).toBe(0);
	});

	it("composes MEMORY.md from diary entries and writes to R2", async () => {
		await seedDiaryEntry(env.DB, {
			title: "Morning briefing",
			content: "Compiled daily update with Gmail and Calendar.",
			category: "briefing",
		});

		const mockResponse =
			"# Memory\n\n## Principles\n\nNone.\n\n## Recent Sessions\n\n- Briefing: Morning briefing";
		const result = await updateMemoryHotCache(env, createMockDeps(mockResponse));

		expect(result.updated).toBe(true);
		expect(result.entriesProcessed).toBe(1);
		expect(result.linesWritten).toBeGreaterThan(0);

		// Verify R2 was written
		const r2Obj = await env.R2_WORKSPACE.get(MEMORY_MD_KEY);
		expect(r2Obj).toBeTruthy();
		const content = await r2Obj?.text();
		expect(content).toContain("Morning briefing");
	});

	it("calls Gemini with the correct model name in URL", async () => {
		await seedDiaryEntry(env.DB, { title: "Model URL test" });

		const fetchLlmSpy = vi.fn().mockResolvedValue(
			new Response(
				JSON.stringify({
					candidates: [{ content: { parts: [{ text: "# Memory\n\nTest" }] } }],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			),
		);
		const deps: HotCacheDeps = { fetchLlm: fetchLlmSpy, stalenessMs: 0 };
		await updateMemoryHotCache(env, deps);

		expect(fetchLlmSpy).toHaveBeenCalledTimes(1);
		const [url] = fetchLlmSpy.mock.calls[0] as [string];
		expect(url).toContain(GEMINI_SUMMARIZATION_MODEL);
	});

	it("preserves existing MEMORY.md when LLM fails", async () => {
		// Seed existing MEMORY.md
		await env.R2_WORKSPACE.put(MEMORY_MD_KEY, "# Existing Memory\n\nPrinciples here.");

		await seedDiaryEntry(env.DB, { title: "Some entry" });

		// stalenessMs: 0 bypasses the staleness check (MEMORY.md was just written above)
		const result = await updateMemoryHotCache(env, { ...createFailingDeps(), stalenessMs: 0 });

		expect(result.updated).toBe(false);
		expect(result.error).toBeTruthy();

		// Existing MEMORY.md untouched
		const r2Obj = await env.R2_WORKSPACE.get(MEMORY_MD_KEY);
		const content = await r2Obj?.text();
		expect(content).toContain("Existing Memory");
	});

	it("caps MEMORY.md at 500 lines", async () => {
		await seedDiaryEntry(env.DB, { title: "Entry" });

		// Return a very long response
		const longResponse = Array.from({ length: 600 }, (_, i) => `Line ${i + 1}`).join("\n");
		const result = await updateMemoryHotCache(env, createMockDeps(longResponse));

		expect(result.updated).toBe(true);
		expect(result.linesWritten).toBeLessThanOrEqual(500);
	});

	it("handles empty LLM response gracefully", async () => {
		await seedDiaryEntry(env.DB, { title: "Entry" });

		// Empty string causes Gemini parser to fail — the error is caught and returned
		const result = await updateMemoryHotCache(env, createMockDeps(""));

		expect(result.updated).toBe(false);
		expect(result.error).toBeTruthy();
	});

	it("strips markdown code fences from LLM response", async () => {
		await seedDiaryEntry(env.DB, { title: "Entry" });

		const fencedResponse = "```markdown\n# Memory\n\nContent here.\n```";
		const result = await updateMemoryHotCache(env, createMockDeps(fencedResponse));

		expect(result.updated).toBe(true);
		const r2Obj = await env.R2_WORKSPACE.get(MEMORY_MD_KEY);
		const content = await r2Obj?.text();
		expect(content).not.toContain("```");
		expect(content).toContain("# Memory");
	});

	it("only processes entries from the last 48 hours", async () => {
		// Seed an old entry (3 days ago)
		const threeDaysAgo = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
		await seedDiaryEntry(env.DB, {
			title: "Old entry",
			indexedAt: threeDaysAgo,
			contentHash: "old-hash-1",
		});

		const result = await updateMemoryHotCache(env, createMockDeps());

		// Old entry should be excluded — no entries to process
		expect(result.updated).toBe(false);
		expect(result.entriesProcessed).toBe(0);
	});

	it("skips update when MEMORY.md was updated within staleness window", async () => {
		// Write a fresh MEMORY.md — its `uploaded` timestamp will be ~now
		await env.R2_WORKSPACE.put(MEMORY_MD_KEY, "# Fresh Memory\n\nJust written.");

		// Seed a diary entry so there IS work to do (but staleness check should skip it)
		await seedDiaryEntry(env.DB, {
			title: "Should be skipped",
			category: "briefing",
		});

		const fetchLlmSpy = vi.fn().mockResolvedValue(
			new Response(
				JSON.stringify({
					candidates: [{ content: { parts: [{ text: "Should not be called" }] } }],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			),
		);
		const deps: HotCacheDeps = { fetchLlm: fetchLlmSpy };
		const result = await updateMemoryHotCache(env, deps);

		expect(result.updated).toBe(false);
		expect(result.entriesProcessed).toBe(0);
		expect(result.linesWritten).toBe(0);
		expect(result.reason).toBe("fresh");
		expect(fetchLlmSpy).not.toHaveBeenCalled();

		// R2 content unchanged
		const r2Obj = await env.R2_WORKSPACE.get(MEMORY_MD_KEY);
		expect(r2Obj).toBeTruthy();
		const content = await r2Obj?.text();
		expect(content).toBe("# Fresh Memory\n\nJust written.");
	});

	it("handles R2 head() failure gracefully and proceeds with update", async () => {
		await seedDiaryEntry(env.DB, { title: "Entry after head failure" });

		// Override R2_WORKSPACE.head to throw — simulates R2 transient failure
		const brokenR2 = {
			...env.R2_WORKSPACE,
			head: async () => {
				throw new Error("R2 transient failure");
			},
			// Keep get and put working so the update can proceed
			get: env.R2_WORKSPACE.get.bind(env.R2_WORKSPACE),
			put: env.R2_WORKSPACE.put.bind(env.R2_WORKSPACE),
		};
		const envWithBrokenHead = { ...env, R2_WORKSPACE: brokenR2 };

		const result = await updateMemoryHotCache(envWithBrokenHead, createMockDeps());
		// Should proceed with update despite head failure (treat as stale)
		expect(result.updated).toBe(true);
	});

	it("excludes archived entries from diary query", async () => {
		// Active entry — should be processed
		await seedDiaryEntry(env.DB, {
			title: "Active entry",
			category: "briefing",
			contentHash: "hash-active-1",
		});
		// Archived entry — should be excluded
		await seedDiaryEntry(env.DB, {
			title: "Archived entry",
			category: "briefing",
			contentHash: "hash-archived-1",
		});
		await env.DB.prepare(
			"UPDATE memory_entries SET archived_at = datetime('now') WHERE title = 'Archived entry'",
		).run();

		const result = await updateMemoryHotCache(env, createMockDeps());

		expect(result.updated).toBe(true);
		expect(result.entriesProcessed).toBe(1); // Only the active entry
	});

	it("processes multiple diary entries from different categories", async () => {
		await seedDiaryEntry(env.DB, {
			title: "Briefing entry",
			category: "briefing",
			contentHash: "hash-brief-1",
		});
		await seedDiaryEntry(env.DB, {
			title: "Chat entry",
			category: "chat",
			contentHash: "hash-chat-1",
		});
		await seedDiaryEntry(env.DB, {
			title: "Project entry",
			category: "project",
			contentHash: "hash-proj-1",
		});

		const result = await updateMemoryHotCache(env, createMockDeps());

		expect(result.updated).toBe(true);
		expect(result.entriesProcessed).toBe(3);
	});
});
