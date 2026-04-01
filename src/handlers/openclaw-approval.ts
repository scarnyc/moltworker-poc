import type { Context } from "hono";
import { z } from "zod";
import {
	type ConfirmationResult,
	pollConfirmation,
	requestConfirmation,
} from "../security/confirmation-gate";
import { AuditLogger } from "../services/audit-logger";
import type { Env } from "../types";

/**
 * Authoritative allowlist of OpenClaw CLI commands permitted for container execution.
 *
 * Includes diagnostics and config-repair commands (e.g., openclaw doctor --fix).
 * Exact string match only — no regex, no pattern matching.
 * Frozen at module load (Invariant #6).
 */
export const OPENCLAW_CLI_ALLOWED_COMMANDS = Object.freeze(
	new Set([
		// Standalone (no gateway required) — KEEP IN SYNC with container/local-tools.js
		"openclaw doctor",
		"openclaw doctor --fix",
		"openclaw config validate",
		"openclaw config get diagnostics",
		"openclaw config get tools",
		"openclaw config get models",
		"openclaw security audit",
		"openclaw skills list",
		"openclaw skills check",
		"openclaw models list",
		"openclaw models status",
		"openclaw plugins list",
		// Gateway-dependent
		"openclaw security audit --deep",
		"openclaw security audit --deep --json",
		"openclaw status",
		"openclaw gateway status",
	]),
);

const CONFIRMATION_ID_RE = /^conf-[a-f0-9]{16}$/;

const ApprovalRequestSchema = z.object({
	command: z.string().min(1).max(200),
	sessionId: z
		.string()
		.min(1)
		.max(100)
		.regex(/^[a-zA-Z0-9_-]+$/),
});

const ApprovalCheckSchema = z.object({
	id: z.string().regex(CONFIRMATION_ID_RE, "Invalid confirmation ID format"),
});

/**
 * Injectable dependencies for testing.
 * vi.mock doesn't work in @cloudflare/vitest-pool-workers — use DI instead.
 */
export interface OpenclawApprovalDeps {
	createAuditLogger: (db: D1Database) => AuditLogger;
	requestConfirmationFn: typeof requestConfirmation;
	pollConfirmationFn: typeof pollConfirmation;
}

const defaultDeps: OpenclawApprovalDeps = {
	createAuditLogger: (db) => new AuditLogger(db),
	requestConfirmationFn: requestConfirmation,
	pollConfirmationFn: pollConfirmation,
};

/**
 * POST /api/sandbox/openclaw/request-approval
 *
 * Container calls this to request approval for an OpenClaw CLI command.
 * Validates against authoritative allowlist, creates D1 pending_confirmation,
 * and sends Telegram approval message with Approve/Deny buttons.
 */
export async function handleOpenclawApprovalRequest(
	c: Context<{ Bindings: Env }>,
	deps: OpenclawApprovalDeps = defaultDeps,
): Promise<Response> {
	const body = await c.req.json().catch(() => null);
	if (!body) {
		return c.json({ error: "Invalid JSON body" }, 400);
	}

	const parsed = ApprovalRequestSchema.safeParse(body);
	if (!parsed.success) {
		return c.json({ error: "Invalid input", details: parsed.error.issues }, 400);
	}

	const { command, sessionId } = parsed.data;

	// Authoritative allowlist — exact string match
	if (!OPENCLAW_CLI_ALLOWED_COMMANDS.has(command)) {
		return c.json({ error: "Command not in approved diagnostic allowlist" }, 403);
	}

	// Audit the approval request (Invariant #2)
	const requestId = `cli-${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
	const auditLogger = deps.createAuditLogger(c.env.DB);
	await auditLogger.logBestEffort({
		request_id: requestId,
		action: "openclaw_cli_approval_request",
		actor: "container",
		details: JSON.stringify({ command, sessionId }),
	});

	// Reuse existing HITL flow — creates D1 record + sends Telegram with buttons
	let result: ConfirmationResult;
	try {
		result = await deps.requestConfirmationFn(c.env as Record<string, unknown>, {
			toolName: "container_openclaw_cli",
			args: { command },
			requestId,
			sessionId,
		});
	} catch (err) {
		const message = err instanceof Error ? err.message : "Confirmation system error";
		return c.json({ error: message }, 500);
	}

	return c.json({
		confirmationId: result.confirmationId,
		status: result.status,
	});
}

/**
 * GET /api/sandbox/openclaw/check-approval?id=conf-...
 *
 * Container polls this to check if the CLI command was approved.
 * Validates that the confirmation belongs to container_openclaw_cli
 * (prevents cross-tool approval reuse).
 */
export async function handleOpenclawApprovalCheck(
	c: Context<{ Bindings: Env }>,
	deps: OpenclawApprovalDeps = defaultDeps,
): Promise<Response> {
	const idParam = c.req.query("id");
	if (!idParam) {
		return c.json({ error: "Missing 'id' query parameter" }, 400);
	}

	const parsed = ApprovalCheckSchema.safeParse({ id: idParam });
	if (!parsed.success) {
		return c.json({ error: "Invalid confirmation ID format" }, 400);
	}

	const confirmationId = parsed.data.id;
	const db = c.env.DB;

	// Verify this confirmation belongs to container_openclaw_cli (cross-tool reuse prevention)
	const record = await db
		.prepare("SELECT tool_name FROM pending_confirmations WHERE id = ?")
		.bind(confirmationId)
		.first<{ tool_name: string }>();

	if (!record) {
		return c.json({ error: "Confirmation not found" }, 404);
	}

	if (record.tool_name !== "container_openclaw_cli") {
		return c.json({ error: "Confirmation does not belong to container_openclaw_cli" }, 403);
	}

	// Reuse existing poll logic (handles TTL expiry, status transitions)
	try {
		const result = await deps.pollConfirmationFn(c.env as Record<string, unknown>, confirmationId);
		return c.json({ status: result.status });
	} catch (err) {
		const message = err instanceof Error ? err.message : "Poll error";
		return c.json({ error: message }, 500);
	}
}

/**
 * POST /api/sandbox/openclaw/consume-approval?id=conf-...
 *
 * Container calls this after executing an approved CLI command to mark
 * the confirmation as consumed (defense-in-depth — prevents approval replay).
 */
export async function handleOpenclawApprovalConsume(
	c: Context<{ Bindings: Env }>,
): Promise<Response> {
	const idParam = c.req.query("id");
	if (!idParam) {
		return c.json({ error: "Missing 'id' query parameter" }, 400);
	}

	const parsed = ApprovalCheckSchema.safeParse({ id: idParam });
	if (!parsed.success) {
		return c.json({ error: "Invalid confirmation ID format" }, 400);
	}

	const confirmationId = parsed.data.id;
	const db = c.env.DB;

	// Only consume approvals belonging to container_openclaw_cli
	try {
		await db
			.prepare(
				"UPDATE pending_confirmations SET status = 'consumed' WHERE id = ? AND tool_name = 'container_openclaw_cli' AND status = 'approved'",
			)
			.bind(confirmationId)
			.run();
	} catch (err) {
		// Best-effort — don't fail the response, but log for observability
		console.error(
			`consume-approval: D1 update failed for ${confirmationId}: ${err instanceof Error ? err.message : String(err)}`,
		);
	}

	return c.json({ ok: true });
}
