import type { AuditEntry } from "../types";

/**
 * Tamper-evident audit logger with SHA-256 hash chain (Invariant #7).
 *
 * Each entry includes:
 * - prev_hash: hash of the previous entry (or "GENESIS" for the first)
 * - entry_hash: SHA-256(prev_hash + request_id + action + actor + details)
 *
 * This forms an append-only chain — any tampering (insertion, deletion,
 * modification) breaks the hash sequence.
 */
export class AuditLogger {
	private lastHash: string | null = null;

	constructor(private db: D1Database) {}

	async log(entry: AuditEntry): Promise<void> {
		try {
			// Fetch prev_hash from the most recent entry (or use GENESIS)
			const prevHash = await this.getPrevHash();

			// Compute entry hash: SHA-256(prev_hash + fields)
			const entryHash = await computeHash(prevHash, entry);

			await this.db
				.prepare(
					"INSERT INTO audit_log (request_id, action, actor, details, prev_hash, entry_hash) VALUES (?, ?, ?, ?, ?, ?)",
				)
				.bind(entry.request_id, entry.action, entry.actor, entry.details, prevHash, entryHash)
				.run();

			this.lastHash = entryHash;
		} catch (err) {
			console.error(
				`[${entry.request_id}] AUDIT_LOG_FAILURE: action="${entry.action}"`,
				err instanceof Error ? err.message : err,
			);
			// Do NOT re-throw — audit failure must not block the request
		}
	}

	private async getPrevHash(): Promise<string> {
		// Use cached last hash if available (avoids extra DB query within same session)
		if (this.lastHash) return this.lastHash;

		try {
			const row = await this.db
				.prepare("SELECT entry_hash FROM audit_log ORDER BY id DESC LIMIT 1")
				.first<{ entry_hash: string | null }>();
			return row?.entry_hash ?? "GENESIS";
		} catch {
			return "GENESIS";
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
