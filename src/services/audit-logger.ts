import type { AuditEntry } from "../types";

export class AuditLogger {
	constructor(private db: D1Database) {}

	async log(entry: AuditEntry): Promise<void> {
		try {
			await this.db
				.prepare("INSERT INTO audit_log (request_id, action, actor, details) VALUES (?, ?, ?, ?)")
				.bind(entry.request_id, entry.action, entry.actor, entry.details)
				.run();
		} catch (err) {
			console.error(
				`[${entry.request_id}] AUDIT_LOG_FAILURE: action="${entry.action}"`,
				err instanceof Error ? err.message : err,
			);
			// Do NOT re-throw — audit failure must not block the request
		}
	}
}
