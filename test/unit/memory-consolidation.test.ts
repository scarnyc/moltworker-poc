import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	type ConsolidationDeps,
	MEMORY_MD_KEY,
	detectSchedulingPatterns,
	handleMemoryConsolidation,
} from "../../src/handlers/memory-consolidation";
import { GEMINI_SUMMARIZATION_MODEL } from "../../src/routing/gemini-models";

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

		const mockContent =
			"# Memory\n\n## Principles\n\nNone.\n\n## Recent Sessions\n\n- Briefing: Morning briefing.";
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
		expect(url).toContain(GEMINI_SUMMARIZATION_MODEL);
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

// ---------------------------------------------------------------------------
// Scheduling Pattern Detection
// ---------------------------------------------------------------------------

async function seedAuditToolCall(
	db: D1Database,
	toolName: string,
	timestamp?: string,
): Promise<void> {
	const ts = timestamp ?? new Date().toISOString();
	await db
		.prepare(
			"INSERT INTO audit_log (request_id, timestamp, action, actor, details) VALUES (?, ?, ?, ?, ?)",
		)
		.bind(crypto.randomUUID(), ts, "mcp_tool_call", "agent", JSON.stringify({ tool: toolName }))
		.run();
}

async function clearAuditLog(): Promise<void> {
	await env.DB.prepare("DELETE FROM audit_log").run();
}

describe("detectSchedulingPatterns", () => {
	beforeEach(async () => {
		await clearAuditLog();
	});

	it("returns patterns for tools called 3+ times in the last 7 days", async () => {
		// seed 5 calls for search_jira
		for (let i = 0; i < 5; i++) {
			await seedAuditToolCall(env.DB, "search_jira");
		}
		// seed 3 calls for google_calendar_events
		for (let i = 0; i < 3; i++) {
			await seedAuditToolCall(env.DB, "google_calendar_events");
		}

		const patterns = await detectSchedulingPatterns(env.DB);

		expect(patterns.length).toBe(2);
		expect(patterns[0].toolName).toBe("search_jira");
		expect(patterns[0].occurrences).toBe(5);
		expect(patterns[0].lastSeen).toBeTruthy();
		expect(patterns[1].toolName).toBe("google_calendar_events");
		expect(patterns[1].occurrences).toBe(3);
	});

	it("excludes tools called fewer than 3 times", async () => {
		await seedAuditToolCall(env.DB, "brave_search");
		await seedAuditToolCall(env.DB, "brave_search");

		const patterns = await detectSchedulingPatterns(env.DB);
		expect(patterns.length).toBe(0);
	});

	it("excludes tool calls older than 7 days", async () => {
		const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();
		for (let i = 0; i < 5; i++) {
			await seedAuditToolCall(env.DB, "old_tool", tenDaysAgo);
		}

		const patterns = await detectSchedulingPatterns(env.DB);
		expect(patterns.length).toBe(0);
	});

	it("returns empty array when no audit entries exist", async () => {
		const patterns = await detectSchedulingPatterns(env.DB);
		expect(patterns).toEqual([]);
	});

	it("returns results ordered by occurrence count descending", async () => {
		for (let i = 0; i < 3; i++) {
			await seedAuditToolCall(env.DB, "low_freq");
		}
		for (let i = 0; i < 10; i++) {
			await seedAuditToolCall(env.DB, "high_freq");
		}

		const patterns = await detectSchedulingPatterns(env.DB);
		expect(patterns[0].toolName).toBe("high_freq");
		expect(patterns[0].occurrences).toBe(10);
		expect(patterns[1].toolName).toBe("low_freq");
		expect(patterns[1].occurrences).toBe(3);
	});

	it("ignores non-mcp_tool_call audit entries", async () => {
		// Seed 5 entries with a different action
		for (let i = 0; i < 5; i++) {
			await env.DB.prepare(
				"INSERT INTO audit_log (request_id, timestamp, action, actor, details) VALUES (?, ?, ?, ?, ?)",
			)
				.bind(
					crypto.randomUUID(),
					new Date().toISOString(),
					"llm_proxy_request",
					"agent",
					JSON.stringify({ tool: "search_jira" }),
				)
				.run();
		}

		const patterns = await detectSchedulingPatterns(env.DB);
		expect(patterns.length).toBe(0);
	});
});
