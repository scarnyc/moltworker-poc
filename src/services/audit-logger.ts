import type { AuditEntry } from "../types";

export class AuditLogger {
	constructor(private db: D1Database) {}

	async log(entry: AuditEntry): Promise<void> {
		await this.db
			.prepare(
				"INSERT INTO audit_log (request_id, action, actor, details) VALUES (?, ?, ?, ?)",
			)
			.bind(entry.request_id, entry.action, entry.actor, entry.details)
			.run();
	}
}
