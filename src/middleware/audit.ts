import type { MiddlewareHandler } from "hono";
import { AuditLogger } from "../services/audit-logger";
import type { Env } from "../types";

export const auditMiddleware: MiddlewareHandler<{ Bindings: Env }> = async (c, next) => {
	const requestId = c.get("requestId") ?? "unknown";
	const logger = new AuditLogger(c.env.DB);

	// Expose AuditLogger to downstream handlers for hash-chain-consistent writes
	c.set("auditLogger" as never, logger);

	await logger.logBestEffort({
		request_id: requestId,
		action: "request",
		actor: "worker",
		details: JSON.stringify({
			method: c.req.method,
			path: c.req.path,
		}),
	});

	await next();
};
