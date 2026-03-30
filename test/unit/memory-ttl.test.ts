import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
	type ConsolidationDeps,
	handleMemoryConsolidation,
} from "../../src/handlers/memory-consolidation";
import { indexEntry } from "../../src/memory/indexer";
import { CATEGORY_TTL_DAYS } from "../../src/tools/mem-observe";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function clearMemoryTables(): Promise<void> {
	await env.DB.prepare("DELETE FROM memory_entries").run();
	await env.DB.prepare(
		"UPDATE memory_stats SET entry_count = 0, total_bytes = 0 WHERE source IN ('openclaw', 'claude-code')",
	).run();
}

function createMockDeps(): ConsolidationDeps {
	return {
		fetchLlm: async () =>
			new Response(
				JSON.stringify({
					candidates: [{ content: { parts: [{ text: "# Memory\n\nConsolidated." }] } }],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			),
	};
}

async function seedEntryDirect(
	db: D1Database,
	overrides: Partial<{
		id: string;
		category: string;
		title: string;
		content: string;
		contentHash: string;
		indexedAt: string;
		expiresAt: string | null;
	}> = {},
): Promise<string> {
	const id = overrides.id ?? crypto.randomUUID();
	await db
		.prepare(
			"INSERT INTO memory_entries (id, source, category, title, content, content_hash, indexed_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
		)
		.bind(
			id,
			"openclaw",
			overrides.category ?? "briefing",
			overrides.title ?? "Test entry",
			overrides.content ?? "Test content for TTL testing.",
			overrides.contentHash ?? crypto.randomUUID(),
			overrides.indexedAt ?? new Date().toISOString(),
			overrides.expiresAt ?? null,
		)
		.run();
	return id;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("Memory TTL", () => {
	beforeEach(async () => {
		await clearMemoryTables();
		try {
			await env.R2_WORKSPACE.delete("workspace/MEMORY.md");
		} catch {
			/* may not exist */
		}
	});

	// -----------------------------------------------------------------------
	// CATEGORY_TTL_DAYS
	// -----------------------------------------------------------------------

	describe("CATEGORY_TTL_DAYS", () => {
		it("has expected categories", () => {
			expect(Object.keys(CATEGORY_TTL_DAYS).sort()).toEqual(
				["briefing", "chat", "principle", "project"].sort(),
			);
		});

		it("briefing → 30 days", () => {
			expect(CATEGORY_TTL_DAYS.briefing).toBe(30);
		});

		it("chat → 14 days", () => {
			expect(CATEGORY_TTL_DAYS.chat).toBe(14);
		});

		it("project → 90 days", () => {
			expect(CATEGORY_TTL_DAYS.project).toBe(90);
		});

		it("principle → null (no expiry)", () => {
			expect(CATEGORY_TTL_DAYS.principle).toBeNull();
		});
	});

	// -----------------------------------------------------------------------
	// indexEntry TTL support
	// -----------------------------------------------------------------------

	describe("indexEntry TTL", () => {
		it("computes correct expires_at when ttl_days provided", async () => {
			const before = Date.now();
			const id = await indexEntry(env.DB, {
				source: "openclaw",
				title: "Briefing note",
				content: "Morning briefing with TTL.",
				filePath: null,
				sourceModified: new Date().toISOString(),
				category: "briefing",
				ttl_days: 30,
			});
			const after = Date.now();

			const row = await env.DB.prepare("SELECT expires_at FROM memory_entries WHERE id = ?")
				.bind(id)
				.first<{ expires_at: string | null }>();

			expect(row).toBeTruthy();
			expect(row?.expires_at).toBeTruthy();

			const expiresMs = new Date(row?.expires_at ?? "").getTime();
			const expectedMin = before + 30 * 86400000;
			const expectedMax = after + 30 * 86400000;
			expect(expiresMs).toBeGreaterThanOrEqual(expectedMin);
			expect(expiresMs).toBeLessThanOrEqual(expectedMax);
		});

		it("sets expires_at to NULL when ttl_days is not provided", async () => {
			const id = await indexEntry(env.DB, {
				source: "openclaw",
				title: "Principle note",
				content: "A fundamental principle that never expires.",
				filePath: null,
				sourceModified: new Date().toISOString(),
				category: "principle",
			});

			const row = await env.DB.prepare("SELECT expires_at FROM memory_entries WHERE id = ?")
				.bind(id)
				.first<{ expires_at: string | null }>();

			expect(row).toBeTruthy();
			expect(row?.expires_at).toBeNull();
		});

		it("sets expires_at to NULL when ttl_days is null", async () => {
			const id = await indexEntry(env.DB, {
				source: "openclaw",
				title: "Null TTL note",
				content: "Explicitly null TTL should not expire.",
				filePath: null,
				sourceModified: new Date().toISOString(),
				category: "principle",
				ttl_days: null,
			});

			const row = await env.DB.prepare("SELECT expires_at FROM memory_entries WHERE id = ?")
				.bind(id)
				.first<{ expires_at: string | null }>();

			expect(row).toBeTruthy();
			expect(row?.expires_at).toBeNull();
		});

		it("sets expires_at to NULL when ttl_days is 0", async () => {
			const id = await indexEntry(env.DB, {
				source: "openclaw",
				title: "Zero TTL note",
				content: "Zero TTL should mean no expiry.",
				filePath: null,
				sourceModified: new Date().toISOString(),
				category: "project",
				ttl_days: 0,
			});

			const row = await env.DB.prepare("SELECT expires_at FROM memory_entries WHERE id = ?")
				.bind(id)
				.first<{ expires_at: string | null }>();

			expect(row).toBeTruthy();
			expect(row?.expires_at).toBeNull();
		});
	});

	// -----------------------------------------------------------------------
	// Midnight cron TTL cleanup
	// -----------------------------------------------------------------------

	describe("midnight cron TTL cleanup", () => {
		it("deletes expired entries", async () => {
			// Insert an expired entry (expires_at in the past)
			const expiredId = await seedEntryDirect(env.DB, {
				contentHash: "ttl-expired-1",
				expiresAt: new Date(Date.now() - 86400000).toISOString(), // 1 day ago
			});

			// Insert a non-expired entry
			const activeId = await seedEntryDirect(env.DB, {
				contentHash: "ttl-active-1",
				expiresAt: new Date(Date.now() + 86400000 * 30).toISOString(), // 30 days from now
			});

			await handleMemoryConsolidation(env, createMockDeps());

			const expired = await env.DB.prepare("SELECT id FROM memory_entries WHERE id = ?")
				.bind(expiredId)
				.first();
			expect(expired).toBeNull();

			const active = await env.DB.prepare("SELECT id FROM memory_entries WHERE id = ?")
				.bind(activeId)
				.first();
			expect(active).toBeTruthy();
		});

		it("preserves entries with NULL expires_at", async () => {
			const permanentId = await seedEntryDirect(env.DB, {
				contentHash: "ttl-permanent-1",
				expiresAt: null,
			});

			await handleMemoryConsolidation(env, createMockDeps());

			const permanent = await env.DB.prepare("SELECT id FROM memory_entries WHERE id = ?")
				.bind(permanentId)
				.first();
			expect(permanent).toBeTruthy();
		});

		it("does not delete entries that have not yet expired", async () => {
			const futureId = await seedEntryDirect(env.DB, {
				contentHash: "ttl-future-1",
				expiresAt: new Date(Date.now() + 86400000 * 90).toISOString(), // 90 days out
			});

			await handleMemoryConsolidation(env, createMockDeps());

			const future = await env.DB.prepare("SELECT id FROM memory_entries WHERE id = ?")
				.bind(futureId)
				.first();
			expect(future).toBeTruthy();
		});
	});
});
