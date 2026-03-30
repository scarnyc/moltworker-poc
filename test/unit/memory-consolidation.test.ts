import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	type ConsolidationDeps,
	MEMORY_MD_KEY,
	handleMemoryConsolidation,
} from "../../src/handlers/memory-consolidation";

async function seedEntry(
	db: D1Database,
	overrides: Partial<{
		category: string;
		title: string;
		content: string;
		contentHash: string;
		indexedAt: string;
	}> = {},
): Promise<void> {
	await db
		.prepare(
			"INSERT INTO memory_entries (id, source, category, title, content, content_hash, indexed_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
		)
		.bind(
			crypto.randomUUID(),
			"openclaw",
			overrides.category ?? "briefing",
			overrides.title ?? "Test entry",
			overrides.content ?? "Test content.",
			overrides.contentHash ?? crypto.randomUUID(),
			overrides.indexedAt ?? new Date().toISOString(),
		)
		.run();
}

async function clearMemoryTables(): Promise<void> {
	await env.DB.prepare("DELETE FROM memory_entries").run();
}

function createMockDeps(
	response = "# Memory\n\n## Principles\n\nNone yet.\n\n## Recent Sessions\n\nConsolidated.",
): ConsolidationDeps {
	return {
		fetchLlm: async () =>
			new Response(
				JSON.stringify({
					candidates: [{ content: { parts: [{ text: response }] } }],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			),
	};
}

function createFailingDeps(): ConsolidationDeps {
	return {
		fetchLlm: async () => new Response("Error", { status: 500 }),
	};
}

describe("Memory Consolidation", () => {
	beforeEach(async () => {
		await clearMemoryTables();
		try {
			await env.R2_WORKSPACE.delete(MEMORY_MD_KEY);
		} catch {
			/* may not exist */
		}
	});

	it("skips when no diary entries exist", async () => {
		const result = await handleMemoryConsolidation(env, createMockDeps());
		expect(result.processed).toBe(false);
		expect(result.entriesLast24h).toBe(0);
		expect(result.entriesLast7d).toBe(0);
	});

	it("processes entries and writes consolidated MEMORY.md", async () => {
		await seedEntry(env.DB, {
			title: "Morning briefing",
			content: "Gmail had 5 priority emails.",
			contentHash: "hash-1",
		});

		const mockContent = "# Memory\n\n## Principles\n\nNone.\n\n## Recent Sessions\n\n- Briefing: Morning briefing.";
		const result = await handleMemoryConsolidation(env, createMockDeps(mockContent));

		expect(result.processed).toBe(true);
		expect(result.entriesLast24h).toBeGreaterThanOrEqual(1);
		expect(result.linesWritten).toBeGreaterThan(0);

		const r2Obj = await env.R2_WORKSPACE.get(MEMORY_MD_KEY);
		expect(r2Obj).toBeTruthy();
		const content = await r2Obj!.text();
		expect(content).toContain("Morning briefing");
	});

	it("handles LLM failure gracefully", async () => {
		await seedEntry(env.DB, { contentHash: "hash-fail-1" });

		const result = await handleMemoryConsolidation(env, createFailingDeps());

		expect(result.processed).toBe(false);
		expect(result.error).toBeTruthy();
	});

	it("handles empty LLM response gracefully", async () => {
		await seedEntry(env.DB, { contentHash: "hash-empty-1" });

		const result = await handleMemoryConsolidation(env, createMockDeps(""));

		expect(result.processed).toBe(false);
		expect(result.error).toBeTruthy();
	});

	it("preserves existing MEMORY.md on failure", async () => {
		await env.R2_WORKSPACE.put(MEMORY_MD_KEY, "# Existing Content\n\nDon't overwrite me.");
		await seedEntry(env.DB, { contentHash: "hash-preserve-1" });

		await handleMemoryConsolidation(env, createFailingDeps());

		const r2Obj = await env.R2_WORKSPACE.get(MEMORY_MD_KEY);
		const content = await r2Obj!.text();
		expect(content).toContain("Existing Content");
	});

	it("includes 7-day entries for pattern detection", async () => {
		// Recent entry
		await seedEntry(env.DB, {
			title: "Today",
			contentHash: "hash-today-1",
		});
		// 3-day-old entry (within 7 days but outside 24h)
		const threeDaysAgo = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
		await seedEntry(env.DB, {
			title: "Three days ago",
			indexedAt: threeDaysAgo,
			contentHash: "hash-3d-1",
		});

		const result = await handleMemoryConsolidation(env, createMockDeps());

		expect(result.processed).toBe(true);
		expect(result.entriesLast24h).toBe(1);
		expect(result.entriesLast7d).toBe(2); // Both entries within 7d window
	});

	it("caps output at 500 lines", async () => {
		await seedEntry(env.DB, { contentHash: "hash-cap-1" });

		const longResponse = Array.from({ length: 600 }, (_, i) => `Line ${i}`).join("\n");
		const result = await handleMemoryConsolidation(env, createMockDeps(longResponse));

		expect(result.processed).toBe(true);
		expect(result.linesWritten).toBeLessThanOrEqual(500);
	});

	it("excludes archived entries from consolidation queries", async () => {
		// Active entry — should be included
		await seedEntry(env.DB, {
			title: "Active entry",
			contentHash: "hash-active-c1",
		});
		// Archived entry — should be excluded
		await seedEntry(env.DB, {
			title: "Archived entry",
			contentHash: "hash-archived-c1",
		});
		await env.DB.prepare(
			"UPDATE memory_entries SET archived_at = datetime('now') WHERE title = 'Archived entry'",
		).run();

		const result = await handleMemoryConsolidation(env, createMockDeps());

		expect(result.processed).toBe(true);
		expect(result.entriesLast24h).toBe(1); // Only active entry
	});

	it("calls Gemini with the correct model name in URL", async () => {
		await seedEntry(env.DB, { contentHash: "hash-model-url-1" });

		const fetchLlmSpy = vi.fn().mockResolvedValue(
			new Response(
				JSON.stringify({
					candidates: [{ content: { parts: [{ text: "# Memory\n\nTest" }] } }],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			),
		);
		const deps: ConsolidationDeps = { fetchLlm: fetchLlmSpy };
		await handleMemoryConsolidation(env, deps);

		expect(fetchLlmSpy).toHaveBeenCalledTimes(1);
		const [url] = fetchLlmSpy.mock.calls[0] as [string];
		expect(url).toContain("gemini-3.1-flash-lite");
	});

	it("creates audit log entry on success", async () => {
		await seedEntry(env.DB, { contentHash: "hash-audit-1" });

		await handleMemoryConsolidation(env, createMockDeps());

		const auditRow = await env.DB.prepare(
			"SELECT * FROM audit_log WHERE action = 'memory_consolidation_complete' ORDER BY timestamp DESC LIMIT 1",
		).first();
		expect(auditRow).toBeTruthy();
	});
});
