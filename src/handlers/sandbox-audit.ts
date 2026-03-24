/**
 * Sandbox Audit Handler
 *
 * POST /api/sandbox/audit — receives audit entries from the container's
 * local MCP tools server and persists them to D1 via AuditLogger.
 *
 * Security invariants enforced:
 *   #1 — credential filter on inbound details (defense-in-depth)
 *   #2 — every entry written to tamper-evident D1 audit log
 */

import type { Context } from "hono";
import { z } from "zod";
import { filterCredentials } from "../security/credential-filter";
import { AuditLogger } from "../services/audit-logger";
import type { Env } from "../types";

const AuditBodySchema = z.object({
	requestId: z.string().min(1, "requestId must not be empty").max(128),
	action: z.string().min(1, "action must not be empty").max(256),
	actor: z.string().min(1, "actor must not be empty").max(128),
	details: z.union([z.string().max(65536), z.record(z.unknown())]),
	sessionId: z.string().optional(),
	timestamp: z.string().optional(),
});

/**
 * Injectable dependencies for testing.
 * vi.mock doesn't work in @cloudflare/vitest-pool-workers — use DI instead.
 */
export interface SandboxAuditDeps {
	createAuditLogger: (db: D1Database) => AuditLogger;
}

const defaultDeps: SandboxAuditDeps = {
	createAuditLogger: (db) => new AuditLogger(db),
};

export async function handleSandboxAudit(
	c: Context<{ Bindings: Env }>,
	deps: SandboxAuditDeps = defaultDeps,
): Promise<Response> {
	// 1. Parse and validate request body
	const body = await c.req.json().catch(() => null);
	const parsed = AuditBodySchema.safeParse(body);
	if (!parsed.success) {
		return c.json({ error: "Invalid request body", details: parsed.error.issues }, 400);
	}

	const { requestId, action, actor, details, sessionId } = parsed.data;

	// 2. Normalize details to string + credential filter (Invariant #1)
	const rawDetails = typeof details === "string" ? details : JSON.stringify(details);
	const safeDetails = filterCredentials(rawDetails);

	// 3. Write to D1 via AuditLogger with container: prefix (Invariant #2)
	const auditLogger = deps.createAuditLogger(c.env.DB);
	try {
		await auditLogger.log({
			request_id: requestId,
			action: `container:${action}`,
			actor,
			details: sessionId ? JSON.stringify({ sessionId, details: safeDetails }) : safeDetails,
		});
	} catch (err) {
		console.error(
			`[sandbox-audit] D1 write failed: ${err instanceof Error ? err.message : String(err)}`,
		);
		return c.json({ error: "Audit persistence failed" }, 503);
	}

	return c.json({ ok: true });
}
