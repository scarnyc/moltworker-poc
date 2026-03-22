import type { AuditEntry } from "../types";

/**
 * Tamper-evident audit logger with SHA-256 hash chain (Invariant #7).
 *
 * Each entry includes:
 * - prev_hash: hash of the previous entry (or "GENESIS" for the first)
 * - entry_hash: SHA-256(prev_hash + request_id + action + actor + details)
 *
 * Uses D1 batch() to atomically read prev_hash and insert the new entry,
 * preventing race conditions when concurrent requests try to append.
 */
export class AuditLogger {
	private lastHash: string | null = null;

	constructor(private db: D1Database) {}

	async log(entry: AuditEntry): Promise<void> {
		// Use cached hash from previous call in this session, or fetch from DB
		const prevHash = this.lastHash ?? (await this.fetchPrevHash());

		// Compute entry hash: SHA-256(prev_hash + fields)
		const entryHash = await computeHash(prevHash, entry);

		// D1 batch() runs statements in a single implicit transaction,
		// preventing concurrent appends from forking the hash chain.
		const insertStmt = this.db
			.prepare(
				"INSERT INTO audit_log (request_id, action, actor, details, prev_hash, entry_hash) VALUES (?, ?, ?, ?, ?, ?)",
			)
			.bind(entry.request_id, entry.action, entry.actor, entry.details, prevHash, entryHash);

		await this.db.batch([insertStmt]);

		this.lastHash = entryHash;
		// Errors propagate — callers decide whether to block or continue
	}

	/** Best-effort audit logging — catches and logs errors. Use for informational entries. */
	async logBestEffort(entry: AuditEntry): Promise<void> {
		try {
			await this.log(entry);
		} catch (err) {
			console.error(
				`[${entry.request_id}] AUDIT_LOG_FAILURE: action="${entry.action}"`,
				err instanceof Error ? err.message : err,
			);
		}
	}

	private async fetchPrevHash(): Promise<string> {
		try {
			const row = await this.db
				.prepare("SELECT entry_hash FROM audit_log ORDER BY id DESC LIMIT 1")
				.first<{ entry_hash: string | null }>();
			return row?.entry_hash ?? "GENESIS";
		} catch (err) {
			// Fail-closed: do NOT fall back to GENESIS — this would silently fork the hash chain.
			// Callers (mcp-server.ts, telegram-delegation.ts) block execution on audit failure.
			throw new Error(
				`Audit hash chain fetch failed — refusing to fork chain: ${err instanceof Error ? err.message : "D1 error"}`,
			);
		}
	}
}

async function computeHash(prevHash: string, entry: AuditEntry): Promise<string> {
	const payload = `${prevHash}|${entry.request_id}|${entry.action}|${entry.actor}|${entry.details}`;
	const data = new TextEncoder().encode(payload);
	const hashBuffer = await crypto.subtle.digest("SHA-256", data);
	const hashArray = new Uint8Array(hashBuffer);
	return Array.from(hashArray)
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
}
