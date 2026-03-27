import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
	archiveStaleEntries,
	cleanStaleWorkspaceFiles,
	deleteNoiseEntries,
	handleMemoryHousekeeping,
} from "../../src/handlers/memory-housekeeping";

async function seedEntry(
	db: D1Database,
	overrides: Partial<{
		id: string;
		category: string;
		title: string;
		content: string;
		contentHash: string;
		indexedAt: string;
		filePath: string | null;
		archivedAt: string | null;
	}> = {},
): Promise<string> {
	const id = overrides.id ?? crypto.randomUUID();
	await db
		.prepare(
			"INSERT INTO memory_entries (id, source, category, title, content, content_hash, indexed_at, file_path, archived_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
		)
		.bind(
			id,
			"openclaw",
			overrides.category ?? "project",
			overrides.title ?? "Test entry",
			overrides.content ?? "Test content.",
			overrides.contentHash ?? crypto.randomUUID(),
			overrides.indexedAt ?? new Date().toISOString(),
			overrides.filePath ?? null,
			overrides.archivedAt ?? null,
		)
		.run();
	return id;
}

async function clearMemoryTables(): Promise<void> {
	await env.DB.prepare("DELETE FROM memory_entries").run();
}

async function entryExists(db: D1Database, id: string): Promise<boolean> {
	const r = await db.prepare("SELECT 1 FROM memory_entries WHERE id = ?").bind(id).first();
	return r !== null;
}

async function isArchived(db: D1Database, id: string): Promise<boolean> {
	const r = await db
		.prepare("SELECT archived_at FROM memory_entries WHERE id = ?")
		.bind(id)
		.first<{ archived_at: string | null }>();
	return r?.archived_at !== null && r?.archived_at !== undefined;
}

describe("Memory Housekeeping", () => {
	beforeEach(async () => {
		await clearMemoryTables();
	});

	describe("deleteNoiseEntries", () => {
		it("deletes greeting entries", async () => {
			const noise1 = await seedEntry(env.DB, { title: "User Greeted the bot", contentHash: "h1" });
			const noise2 = await seedEntry(env.DB, {
				title: "User greeted; no task started yet",
				contentHash: "h2",
			});
			const keep = await seedEntry(env.DB, { title: "Real project entry", contentHash: "h3" });

			const deleted = await deleteNoiseEntries(env.DB);
			expect(deleted).toBeGreaterThanOrEqual(2);
			expect(await entryExists(env.DB, noise1)).toBe(false);
			expect(await entryExists(env.DB, noise2)).toBe(false);
			expect(await entryExists(env.DB, keep)).toBe(true);
		});

		it("deletes fallback diary entries", async () => {
			const noise = await seedEntry(env.DB, {
				title: "Fallback diary: ## Prior conversation",
				contentHash: "h4",
			});
			const keep = await seedEntry(env.DB, { title: "Meaningful diary entry", contentHash: "h5" });

			const deleted = await deleteNoiseEntries(env.DB);
			expect(deleted).toBeGreaterThanOrEqual(1);
			expect(await entryExists(env.DB, noise)).toBe(false);
			expect(await entryExists(env.DB, keep)).toBe(true);
		});

		it("returns 0 when no noise entries exist", async () => {
			await seedEntry(env.DB, { title: "Good entry", contentHash: "h6" });
			const deleted = await deleteNoiseEntries(env.DB);
			expect(deleted).toBe(0);
		});
	});

	describe("archiveStaleEntries", () => {
		it("archives chat entries older than 14 days", async () => {
			const old = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString();
			const stale = await seedEntry(env.DB, { category: "chat", indexedAt: old, contentHash: "c1" });
			const recent = await seedEntry(env.DB, { category: "chat", contentHash: "c2" });

			const archived = await archiveStaleEntries(env.DB);
			expect(archived).toBeGreaterThanOrEqual(1);
			expect(await isArchived(env.DB, stale)).toBe(true);
			expect(await isArchived(env.DB, recent)).toBe(false);
		});

		it("archives briefing entries older than 7 days", async () => {
			const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
			const stale = await seedEntry(env.DB, {
				category: "briefing",
				indexedAt: old,
				contentHash: "b1",
			});

			const archived = await archiveStaleEntries(env.DB);
			expect(archived).toBeGreaterThanOrEqual(1);
			expect(await isArchived(env.DB, stale)).toBe(true);
		});

		it("archives project entries older than 30 days", async () => {
			const old = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString();
			const stale = await seedEntry(env.DB, {
				category: "project",
				indexedAt: old,
				contentHash: "p1",
			});

			const archived = await archiveStaleEntries(env.DB);
			expect(archived).toBeGreaterThanOrEqual(1);
			expect(await isArchived(env.DB, stale)).toBe(true);
		});

		it("never archives principle entries", async () => {
			const old = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000).toISOString();
			const principle = await seedEntry(env.DB, {
				category: "principle",
				indexedAt: old,
				contentHash: "pr1",
			});

			await archiveStaleEntries(env.DB);
			expect(await isArchived(env.DB, principle)).toBe(false);
		});

		it("does not re-archive already archived entries", async () => {
			const old = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString();
			const alreadyArchived = await seedEntry(env.DB, {
				category: "chat",
				indexedAt: old,
				archivedAt: "2026-01-01T00:00:00Z",
				contentHash: "c3",
			});

			// Capture the original archived_at value
			const before = await env.DB
				.prepare("SELECT archived_at FROM memory_entries WHERE id = ?")
				.bind(alreadyArchived)
				.first<{ archived_at: string }>();

			await archiveStaleEntries(env.DB);

			// archived_at should not change (still the original value)
			const after = await env.DB
				.prepare("SELECT archived_at FROM memory_entries WHERE id = ?")
				.bind(alreadyArchived)
				.first<{ archived_at: string }>();
			expect(after?.archived_at).toBe(before?.archived_at);
		});
	});

	describe("cleanStaleWorkspaceFiles", () => {
		it("deletes R2 objects for archived entries with workspace paths", async () => {
			const key = "workspace/memory/projects/stale-interview.md";
			await env.R2_WORKSPACE.put(key, "stale content");
			await seedEntry(env.DB, {
				filePath: key,
				archivedAt: "2026-03-01T00:00:00Z",
				contentHash: "r1",
			});

			const cleaned = await cleanStaleWorkspaceFiles(env.DB, env.R2_WORKSPACE);
			expect(cleaned).toBeGreaterThanOrEqual(1);

			const obj = await env.R2_WORKSPACE.get(key);
			expect(obj).toBeNull();
		});

		it("ignores archived entries without workspace/memory/ paths", async () => {
			await seedEntry(env.DB, {
				filePath: "workspace/data/tasks.md",
				archivedAt: "2026-03-01T00:00:00Z",
				contentHash: "r2",
			});

			const cleaned = await cleanStaleWorkspaceFiles(env.DB, env.R2_WORKSPACE);
			expect(cleaned).toBe(0);
		});

		it("returns 0 when no archived entries with file paths exist", async () => {
			await seedEntry(env.DB, { contentHash: "r3" });
			const cleaned = await cleanStaleWorkspaceFiles(env.DB, env.R2_WORKSPACE);
			expect(cleaned).toBe(0);
		});
	});

	describe("handleMemoryHousekeeping (integration)", () => {
		it("runs all three phases", async () => {
			const noiseId = await seedEntry(env.DB, {
				title: "User Greeted bot",
				contentHash: "i1",
			});
			const old = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString();
			const staleId = await seedEntry(env.DB, {
				category: "chat",
				indexedAt: old,
				contentHash: "i2",
			});
			const activeId = await seedEntry(env.DB, {
				title: "Active project",
				contentHash: "i3",
			});

			const result = await handleMemoryHousekeeping({
				DB: env.DB,
				R2_WORKSPACE: env.R2_WORKSPACE,
			});

			expect(result.deleted).toBeGreaterThanOrEqual(1);
			expect(result.archived).toBeGreaterThanOrEqual(1);
			expect(result.error).toBeUndefined();
			// Verify specific entries
			expect(await entryExists(env.DB, noiseId)).toBe(false);
			expect(await isArchived(env.DB, staleId)).toBe(true);
			expect(await entryExists(env.DB, activeId)).toBe(true);
			expect(await isArchived(env.DB, activeId)).toBe(false);
		});

		it("returns error on failure without throwing", async () => {
			const brokenDb = {
				prepare: () => {
					throw new Error("DB down");
				},
			} as unknown as D1Database;

			const result = await handleMemoryHousekeeping({
				DB: brokenDb,
				R2_WORKSPACE: env.R2_WORKSPACE,
			});
			expect(result.error).toContain("DB down");
			expect(result.deleted).toBe(0);
		});
	});
});
