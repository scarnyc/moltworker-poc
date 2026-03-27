/**
 * Memory Housekeeping — Staleness Cron
 *
 * Called after midnight consolidation. Deletes noise entries and archives
 * stale entries by category + age. Optionally removes archived R2 workspace
 * files so they no longer appear in OC's eager-load path.
 *
 * Staleness rules:
 *   - Noise (greeting/fallback): DELETE immediately
 *   - Chat: archive after 14 days
 *   - Briefing: archive after 7 days
 *   - Project: archive after 30 days
 *   - Principle: never archive
 */

export interface HousekeepingResult {
	readonly deleted: number;
	readonly archived: number;
	readonly r2Cleaned: number;
	readonly error?: string;
}

/**
 * Run memory housekeeping — noise cleanup, stale archival, R2 file removal.
 */
export async function handleMemoryHousekeeping(
	env: { DB: D1Database; R2_WORKSPACE: R2Bucket },
): Promise<HousekeepingResult> {
	try {
		const deleted = await deleteNoiseEntries(env.DB);
		const archived = await archiveStaleEntries(env.DB);
		const r2Cleaned = await cleanStaleWorkspaceFiles(env.DB, env.R2_WORKSPACE);

		return { deleted, archived, r2Cleaned };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		console.error(`[memory-housekeeping] Failed: ${message}`);
		return { deleted: 0, archived: 0, r2Cleaned: 0, error: message };
	}
}

/**
 * Delete noise entries — greetings, fallback diaries (any age).
 */
export async function deleteNoiseEntries(db: D1Database): Promise<number> {
	const result = await db
		.prepare(
			`DELETE FROM memory_entries WHERE
				title LIKE '%Greeted%'
				OR title LIKE '%greeted%'
				OR title = 'User greeted; no task started yet'
				OR title = 'Handled simple greeting after loading workspace context'
				OR title LIKE 'Fallback diary:%'`,
		)
		.run();

	const count = result.meta.changes;
	if (count > 0) {
		console.log(`[memory-housekeeping] Deleted ${count} noise entries`);
	}
	return count;
}

/**
 * Archive stale entries by category + age threshold.
 * Principles are never archived.
 */
export async function archiveStaleEntries(db: D1Database): Promise<number> {
	const rules: Array<{ category: string; days: number }> = [
		{ category: "chat", days: 14 },
		{ category: "briefing", days: 7 },
		{ category: "project", days: 30 },
	];

	let total = 0;
	for (const rule of rules) {
		const result = await db
			.prepare(
				`UPDATE memory_entries SET archived_at = datetime('now')
				 WHERE category = ? AND archived_at IS NULL
				 AND indexed_at < datetime('now', ?)`,
			)
			.bind(rule.category, `-${rule.days} days`)
			.run();

		total += result.meta.changes;
	}

	if (total > 0) {
		console.log(`[memory-housekeeping] Archived ${total} stale entries`);
	}
	return total;
}

/**
 * Remove R2 workspace files for archived entries.
 * Only acts on entries with file_path under workspace/memory/.
 */
export async function cleanStaleWorkspaceFiles(
	db: D1Database,
	r2: R2Bucket,
): Promise<number> {
	const result = await db
		.prepare(
			`SELECT id, file_path FROM memory_entries
			 WHERE archived_at IS NOT NULL AND file_path LIKE 'workspace/memory/%'`,
		)
		.all<{ id: string; file_path: string }>();

	const rows = result.results ?? [];
	let cleaned = 0;

	for (const row of rows) {
		try {
			await r2.delete(row.file_path);
			cleaned++;
		} catch (err) {
			console.warn(
				`[memory-housekeeping] Failed to delete R2 ${row.file_path}: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	}

	if (cleaned > 0) {
		console.log(`[memory-housekeeping] Removed ${cleaned} stale R2 workspace files`);
	}
	return cleaned;
}
