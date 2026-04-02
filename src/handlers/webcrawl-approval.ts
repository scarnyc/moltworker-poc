import type { Context } from "hono";
import { z } from "zod";
import {
	type ConfirmationResult,
	pollConfirmation,
	requestConfirmation,
} from "../security/confirmation-gate";
import { validateBrowserUrl } from "../security/network-policy";
import { AuditLogger } from "../services/audit-logger";
import type { Env } from "../types";

const CONFIRMATION_ID_RE = /^conf-[a-f0-9]{16}$/;

const ApprovalRequestSchema = z.object({
	url: z.string().url().max(2048),
	sessionId: z
		.string()
		.min(1)
		.max(100)
		.regex(/^[a-zA-Z0-9_-]+$/),
	mode: z.string().optional(),
});

const ApprovalCheckSchema = z.object({
	id: z.string().regex(CONFIRMATION_ID_RE, "Invalid confirmation ID format"),
});

/**
 * Injectable dependencies for testing.
 * vi.mock doesn't work in @cloudflare/vitest-pool-workers — use DI instead.
 */
export interface WebcrawlApprovalDeps {
	createAuditLogger: (db: D1Database) => AuditLogger;
	requestConfirmationFn: typeof requestConfirmation;
	pollConfirmationFn: typeof pollConfirmation;
	validateBrowserUrlFn: typeof validateBrowserUrl;
}

const defaultDeps: WebcrawlApprovalDeps = {
	createAuditLogger: (db) => new AuditLogger(db),
	requestConfirmationFn: requestConfirmation,
	pollConfirmationFn: pollConfirmation,
	validateBrowserUrlFn: validateBrowserUrl,
};

/**
 * POST /api/sandbox/webcrawl/request-approval
 *
 * Container calls this to request approval for a web crawl.
 * Validates URL via SSRF check, creates D1 pending_confirmation,
 * and sends Telegram approval message with Approve/Deny buttons.
 */
export async function handleWebcrawlApprovalRequest(
	c: Context<{ Bindings: Env }>,
	deps: WebcrawlApprovalDeps = defaultDeps,
): Promise<Response> {
	// Audit ALL incoming requests before validation (no silent failure zone — Invariant #2)
	const requestId = `crawl-${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
	const auditLogger = deps.createAuditLogger(c.env.DB);

	const body = await c.req.json().catch(() => null);
	if (!body) {
		await auditLogger.logBestEffort({
			request_id: requestId,
			action: "webcrawl_approval_rejected",
			actor: "container",
			details: JSON.stringify({ reason: "invalid_json" }),
		});
		return c.json({ error: "Invalid JSON body" }, 400);
	}

	const parsed = ApprovalRequestSchema.safeParse(body);
	if (!parsed.success) {
		await auditLogger.logBestEffort({
			request_id: requestId,
			action: "webcrawl_approval_rejected",
			actor: "container",
			details: JSON.stringify({ reason: "validation_failed", issues: parsed.error.issues }),
		});
		return c.json({ error: "Invalid input", details: parsed.error.issues }, 400);
	}

	const { url, sessionId, mode } = parsed.data;

	// SSRF validation (Invariant #8) — blocks private IPs, metadata, exfiltration domains
	try {
		deps.validateBrowserUrlFn(url);
	} catch (err) {
		const message = err instanceof Error ? err.message : "URL validation failed";
		await auditLogger.logBestEffort({
			request_id: requestId,
			action: "webcrawl_approval_rejected",
			actor: "container",
			details: JSON.stringify({ reason: "ssrf_blocked", url, message }),
		});
		return c.json({ error: message }, 400);
	}
	await auditLogger.logBestEffort({
		request_id: requestId,
		action: "webcrawl_approval_request",
		actor: "container",
		details: JSON.stringify({ url, sessionId, mode }),
	});

	// Reuse existing HITL flow — creates D1 record + sends Telegram with buttons
	let result: ConfirmationResult;
	try {
		result = await deps.requestConfirmationFn(c.env as Record<string, unknown>, {
			toolName: "container_web_crawl",
			args: { url, mode: mode ?? "markdown" },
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
 * GET /api/sandbox/webcrawl/check-approval?id=conf-...
 *
 * Container polls this to check if the web crawl was approved.
 * Validates that the confirmation belongs to container_web_crawl
 * (prevents cross-tool approval reuse).
 */
export async function handleWebcrawlApprovalCheck(
	c: Context<{ Bindings: Env }>,
	deps: WebcrawlApprovalDeps = defaultDeps,
): Promise<Response> {
	const auditLogger = deps.createAuditLogger(c.env.DB);

	const idParam = c.req.query("id");
	if (!idParam) {
		await auditLogger.logBestEffort({
			request_id: "check-unknown",
			action: "webcrawl_check_rejected",
			actor: "container",
			details: JSON.stringify({ reason: "missing_id" }),
		});
		return c.json({ error: "Missing 'id' query parameter" }, 400);
	}

	const parsed = ApprovalCheckSchema.safeParse({ id: idParam });
	if (!parsed.success) {
		await auditLogger.logBestEffort({
			request_id: `check-${idParam}`,
			action: "webcrawl_check_rejected",
			actor: "container",
			details: JSON.stringify({ reason: "invalid_format", id: idParam }),
		});
		return c.json({ error: "Invalid confirmation ID format" }, 400);
	}

	const confirmationId = parsed.data.id;
	const db = c.env.DB;

	// Verify this confirmation belongs to container_web_crawl (cross-tool reuse prevention)
	let record: { tool_name: string } | null;
	try {
		record = await db
			.prepare("SELECT tool_name FROM pending_confirmations WHERE id = ?")
			.bind(confirmationId)
			.first<{ tool_name: string }>();
	} catch (err) {
		const message = err instanceof Error ? err.message : "D1 query failed";
		return c.json({ error: `Database error: ${message}` }, 500);
	}

	if (!record) {
		await auditLogger.logBestEffort({
			request_id: `check-${confirmationId}`,
			action: "webcrawl_check_rejected",
			actor: "container",
			details: JSON.stringify({ reason: "not_found", confirmationId }),
		});
		return c.json({ error: "Confirmation not found" }, 404);
	}

	if (record.tool_name !== "container_web_crawl") {
		await auditLogger.logBestEffort({
			request_id: `check-${confirmationId}`,
			action: "webcrawl_check_rejected",
			actor: "container",
			details: JSON.stringify({
				reason: "cross_tool_reuse",
				confirmationId,
				tool_name: record.tool_name,
			}),
		});
		return c.json({ error: "Confirmation does not belong to container_web_crawl" }, 403);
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
 * POST /api/sandbox/webcrawl/consume-approval?id=conf-...
 *
 * Container calls this after executing an approved web crawl to mark
 * the confirmation as consumed (defense-in-depth — prevents approval replay).
 */
export async function handleWebcrawlApprovalConsume(
	c: Context<{ Bindings: Env }>,
): Promise<Response> {
	const db = c.env.DB;
	const auditLogger = new AuditLogger(db);

	const idParam = c.req.query("id");
	if (!idParam) {
		await auditLogger.logBestEffort({
			request_id: "consume-unknown",
			action: "webcrawl_consume_rejected",
			actor: "container",
			details: JSON.stringify({ reason: "missing_id" }),
		});
		return c.json({ error: "Missing 'id' query parameter" }, 400);
	}

	const parsed = ApprovalCheckSchema.safeParse({ id: idParam });
	if (!parsed.success) {
		await auditLogger.logBestEffort({
			request_id: `consume-${idParam}`,
			action: "webcrawl_consume_rejected",
			actor: "container",
			details: JSON.stringify({ reason: "invalid_format", id: idParam }),
		});
		return c.json({ error: "Invalid confirmation ID format" }, 400);
	}

	const confirmationId = parsed.data.id;

	// Audit consumption attempt (Invariant #2)
	await auditLogger.logBestEffort({
		request_id: `consume-${confirmationId}`,
		action: "webcrawl_approval_consume",
		actor: "container",
		details: JSON.stringify({ confirmationId }),
	});

	// Only consume approvals belonging to container_web_crawl
	try {
		await db
			.prepare(
				"UPDATE pending_confirmations SET status = 'consumed' WHERE id = ? AND tool_name = 'container_web_crawl' AND status = 'approved'",
			)
			.bind(confirmationId)
			.run();
	} catch (err) {
		// Best-effort — don't fail the response, but log for observability
		// Structured JSON for Workers log parsing (audit logger unavailable — it uses D1 too)
		console.error(
			JSON.stringify({
				handler: "webcrawl-consume-approval",
				confirmationId,
				error: err instanceof Error ? err.message : String(err),
				ts: new Date().toISOString(),
			}),
		);
	}

	return c.json({ ok: true });
}
