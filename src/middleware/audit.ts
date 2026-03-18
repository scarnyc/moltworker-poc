import type { MiddlewareHandler } from "hono";
import type { Env } from "../types";
import { AuditLogger } from "../services/audit-logger";

export const auditMiddleware: MiddlewareHandler<{ Bindings: Env }> = async (
	c,
	next,
) => {
	const requestId = c.get("requestId");
	const logger = new AuditLogger(c.env.DB);

	await logger.log({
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
