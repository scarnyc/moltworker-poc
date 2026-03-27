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

import { filterCredentials } from "../security/credential-filter";
import { AuditLogger } from "../services/audit-logger";
import type { MemoryCategory } from "../types";

export interface HousekeepingResult {
	readonly deleted: number;
	readonly archived: number;
	readonly r2Cleaned: number;
	readonly errors?: readonly string[];
}

/**
 * Run memory housekeeping — noise cleanup, stale archival, R2 file removal.
 * Each phase runs independently so partial progress is preserved on failure.
 */
export async function handleMemoryHousekeeping(env: {
	DB: D1Database;
	R2_WORKSPACE: R2Bucket;
}): Promise<HousekeepingResult> {
	const logger = new AuditLogger(env.DB);
	const requestId = crypto.randomUUID();

	let deleted = 0;
	let archived = 0;
	let r2Cleaned = 0;
	const errors: string[] = [];

	try {
		deleted = await deleteNoiseEntries(env.DB);
	} catch (err) {
		errors.push(`noise: ${filterCredentials(err instanceof Error ? err.message : String(err))}`);
	}

	try {
		archived = await archiveStaleEntries(env.DB);
	} catch (err) {
		errors.push(`archive: ${filterCredentials(err instanceof Error ? err.message : String(err))}`);
	}

	try {
		r2Cleaned = await cleanStaleWorkspaceFiles(env.DB, env.R2_WORKSPACE);
	} catch (err) {
		errors.push(`r2: ${filterCredentials(err instanceof Error ? err.message : String(err))}`);
	}

	if (errors.length > 0) {
		console.error(`[memory-housekeeping] Errors: ${errors.join("; ")}`);
	}

	// Audit the housekeeping results (Invariant #2)
	await logger.logBestEffort({
		request_id: requestId,
		action: "memory_housekeeping_complete",
		actor: "cron",
		details: JSON.stringify({
			deleted,
			archived,
			r2Cleaned,
			...(errors.length > 0 ? { errors } : {}),
		}),
	});

	return {
		deleted,
		archived,
		r2Cleaned,
		...(errors.length > 0 ? { errors } : {}),
	};
}

/**
 * Delete noise entries — greetings, fallback diaries (any age).
 * Patterns are prefix-matched to avoid over-broad deletion.
 */
export async function deleteNoiseEntries(db: D1Database): Promise<number> {
	const result = await db
		.prepare(
			`DELETE FROM memory_entries WHERE
				title LIKE 'User Greeted%'
				OR title LIKE 'User greeted%'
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

/** Staleness rules by category — principles are never archived. */
const STALENESS_RULES: ReadonlyArray<{ category: MemoryCategory; days: number }> = [
	{ category: "chat", days: 14 },
	{ category: "briefing", days: 7 },
	{ category: "project", days: 30 },
];

/**
 * Archive stale entries by category + age threshold.
 * Principles are never archived.
 */
export async function archiveStaleEntries(db: D1Database): Promise<number> {
	let total = 0;
	for (const rule of STALENESS_RULES) {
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
 * Nulls out file_path after successful deletion to prevent re-processing.
 */
export async function cleanStaleWorkspaceFiles(db: D1Database, r2: R2Bucket): Promise<number> {
	const result = await db
		.prepare(
			`SELECT id, file_path FROM memory_entries
			 WHERE archived_at IS NOT NULL AND file_path LIKE 'workspace/memory/%'`,
		)
		.all<{ id: string; file_path: string }>();

	const rows = result.results ?? [];
	let cleaned = 0;
	let failed = 0;

	for (const row of rows) {
		try {
			await r2.delete(row.file_path);
			await db
				.prepare("UPDATE memory_entries SET file_path = NULL WHERE id = ?")
				.bind(row.id)
				.run();
			cleaned++;
		} catch (err) {
			failed++;
			console.warn(
				`[memory-housekeeping] Failed to delete R2 ${row.file_path}: ${filterCredentials(err instanceof Error ? err.message : String(err))}`,
			);
		}
	}

	if (failed > 0) {
		console.error(
			`[memory-housekeeping] R2 cleanup: ${failed}/${rows.length} deletions failed — check R2 connectivity`,
		);
	}
	if (cleaned > 0) {
		console.log(`[memory-housekeeping] Removed ${cleaned} stale R2 workspace files`);
	}
	return cleaned;
}
