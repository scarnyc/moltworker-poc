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

async function getFilePath(db: D1Database, id: string): Promise<string | null> {
	const r = await db
		.prepare("SELECT file_path FROM memory_entries WHERE id = ?")
		.bind(id)
		.first<{ file_path: string | null }>();
	return r?.file_path ?? null;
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

		it("deletes exact 'Handled simple greeting' title", async () => {
			const noise = await seedEntry(env.DB, {
				title: "Handled simple greeting after loading workspace context",
				contentHash: "h-exact-1",
			});
			const keep = await seedEntry(env.DB, {
				title: "Handled complex request",
				contentHash: "h-exact-2",
			});

			const deleted = await deleteNoiseEntries(env.DB);
			expect(deleted).toBeGreaterThanOrEqual(1);
			expect(await entryExists(env.DB, noise)).toBe(false);
			expect(await entryExists(env.DB, keep)).toBe(true);
		});

		it("does not delete entries with 'greeted' in non-prefix position", async () => {
			const safe = await seedEntry(env.DB, {
				title: "Client was greeted at the office — discussed Q4 strategy",
				contentHash: "h-safe-1",
			});

			await deleteNoiseEntries(env.DB);
			// Other test files may leave noise entries in shared D1 — assert on specific entry only
			expect(await entryExists(env.DB, safe)).toBe(true);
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
			const stale = await seedEntry(env.DB, {
				category: "chat",
				indexedAt: old,
				contentHash: "c1",
			});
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

		it("does not archive entries with unrecognized categories", async () => {
			const old = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000).toISOString();
			const custom = await seedEntry(env.DB, {
				category: "observation",
				indexedAt: old,
				contentHash: "o1",
			});

			await archiveStaleEntries(env.DB);
			expect(await isArchived(env.DB, custom)).toBe(false);
		});

		it("does not re-archive already archived entries", async () => {
			const old = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString();
			const alreadyArchived = await seedEntry(env.DB, {
				category: "chat",
				indexedAt: old,
				archivedAt: "2026-01-01T00:00:00Z",
				contentHash: "c3",
			});

			const before = await env.DB.prepare("SELECT archived_at FROM memory_entries WHERE id = ?")
				.bind(alreadyArchived)
				.first<{ archived_at: string }>();

			await archiveStaleEntries(env.DB);

			const after = await env.DB.prepare("SELECT archived_at FROM memory_entries WHERE id = ?")
				.bind(alreadyArchived)
				.first<{ archived_at: string }>();
			expect(after?.archived_at).toBe(before?.archived_at);
		});
	});

	describe("cleanStaleWorkspaceFiles", () => {
		it("deletes R2 objects and nulls file_path for archived entries", async () => {
			const key = "workspace/memory/projects/stale-interview.md";
			await env.R2_WORKSPACE.put(key, "stale content");
			const entryId = await seedEntry(env.DB, {
				filePath: key,
				archivedAt: "2026-03-01T00:00:00Z",
				contentHash: "r1",
			});

			const cleaned = await cleanStaleWorkspaceFiles(env.DB, env.R2_WORKSPACE);
			expect(cleaned).toBeGreaterThanOrEqual(1);

			const obj = await env.R2_WORKSPACE.get(key);
			expect(obj).toBeNull();

			// file_path should be nulled out so it won't be re-processed
			expect(await getFilePath(env.DB, entryId)).toBeNull();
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

		it("continues cleaning when one R2 delete fails", async () => {
			const key1 = "workspace/memory/projects/fail.md";
			const key2 = "workspace/memory/projects/succeed.md";
			await env.R2_WORKSPACE.put(key2, "content");

			const id1 = await seedEntry(env.DB, {
				filePath: key1,
				archivedAt: "2026-03-01T00:00:00Z",
				contentHash: "r-fail-1",
			});
			const id2 = await seedEntry(env.DB, {
				filePath: key2,
				archivedAt: "2026-03-01T00:00:00Z",
				contentHash: "r-fail-2",
			});

			// Create a wrapper that fails on the first key
			const failingR2 = {
				...env.R2_WORKSPACE,
				delete: async (keyArg: string) => {
					if (keyArg === key1) throw new Error("R2 unreachable");
					return env.R2_WORKSPACE.delete(keyArg);
				},
			} as unknown as R2Bucket;

			const cleaned = await cleanStaleWorkspaceFiles(env.DB, failingR2);
			expect(cleaned).toBe(1);

			// Failed entry retains file_path for retry
			expect(await getFilePath(env.DB, id1)).toBe(key1);
			// Successful entry has file_path nulled
			expect(await getFilePath(env.DB, id2)).toBeNull();
		});
	});

	describe("handleMemoryHousekeeping (integration)", () => {
		it("runs all three phases and creates audit entry", async () => {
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
			expect(result.errors).toBeUndefined();
			expect(await entryExists(env.DB, noiseId)).toBe(false);
			expect(await isArchived(env.DB, staleId)).toBe(true);
			expect(await entryExists(env.DB, activeId)).toBe(true);
			expect(await isArchived(env.DB, activeId)).toBe(false);

			// Verify audit entry was created (Invariant #2)
			const audit = await env.DB.prepare(
				"SELECT action, details FROM audit_log WHERE action = 'memory_housekeeping_complete' ORDER BY timestamp DESC LIMIT 1",
			).first<{ action: string; details: string }>();
			expect(audit).not.toBeNull();
			expect(audit?.action).toBe("memory_housekeeping_complete");
			const details = JSON.parse(audit?.details ?? "{}");
			expect(details.deleted).toBeGreaterThanOrEqual(1);
			expect(details.archived).toBeGreaterThanOrEqual(1);
		});

		it("runs R2 cleanup phase in integration", async () => {
			const key = "workspace/memory/projects/stale-file.md";
			await env.R2_WORKSPACE.put(key, "stale content");
			await seedEntry(env.DB, {
				filePath: key,
				archivedAt: "2026-03-01T00:00:00Z",
				contentHash: "i-r2-1",
			});

			const result = await handleMemoryHousekeeping({
				DB: env.DB,
				R2_WORKSPACE: env.R2_WORKSPACE,
			});

			expect(result.r2Cleaned).toBeGreaterThanOrEqual(1);
			const obj = await env.R2_WORKSPACE.get(key);
			expect(obj).toBeNull();
		});

		it("preserves partial progress when a phase fails", async () => {
			const brokenDb = {
				prepare: () => {
					throw new Error("DB down");
				},
			} as unknown as D1Database;

			const result = await handleMemoryHousekeeping({
				DB: brokenDb,
				R2_WORKSPACE: env.R2_WORKSPACE,
			});
			expect(result.errors).toBeDefined();
			expect(result.errors?.length).toBeGreaterThanOrEqual(1);
			expect(result.deleted).toBe(0);
		});

		it("returns errors array on failure without throwing", async () => {
			const brokenDb = {
				prepare: () => {
					throw new Error("DB down");
				},
			} as unknown as D1Database;

			const result = await handleMemoryHousekeeping({
				DB: brokenDb,
				R2_WORKSPACE: env.R2_WORKSPACE,
			});
			expect(result.errors).toBeDefined();
			expect(result.errors?.some((e) => e.includes("DB down"))).toBe(true);
			expect(result.deleted).toBe(0);
		});
	});
});
