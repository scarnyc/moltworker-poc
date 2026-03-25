import type { Context, MiddlewareHandler } from "hono";
import { z } from "zod";
import type { Env } from "../types";

const ExportQuerySchema = z.object({
	format: z.enum(["cef", "jsonl"]).default("jsonl"),
	since: z.string().datetime().optional(),
	until: z.string().datetime().optional(),
	limit: z.coerce.number().int().min(1).max(10000).default(1000),
});

/** Admin auth middleware — validates bearer token from ADMIN_API_KEY secret */
export function adminAuth(): MiddlewareHandler<{ Bindings: Env }> {
	return async (c, next) => {
		const adminKey = (c.env as Record<string, unknown>).ADMIN_API_KEY as string | undefined;
		if (!adminKey) {
			return c.json({ error: "Admin API not configured" }, 503);
		}
		const authHeader = c.req.header("Authorization");
		if (!authHeader?.startsWith("Bearer ")) {
			return c.json({ error: "Authorization required" }, 401);
		}
		const token = authHeader.slice(7);
		// Constant-time comparison to prevent timing-based token extraction
		if (!timingSafeCompare(token, adminKey)) {
			return c.json({ error: "Invalid admin token" }, 401);
		}
		await next();
	};
}

// Severity mapping for CEF format
export const CEF_SEVERITY: Record<string, number> = {
	injection_blocked: 9,
	result_injection_blocked: 9,
	tool_denied: 7,
	injection_flagged: 5,
	result_injection_flagged: 5,
	mcp_tool_call: 3,
};

export function toCefLine(row: Record<string, unknown>): string {
	const action = String(row.action ?? "unknown");
	const severity = CEF_SEVERITY[action] ?? 3;
	const actor = String(row.actor ?? "unknown");
	const requestId = String(row.request_id ?? "unknown");
	const details = String(row.details ?? "")
		.replace(/\\/g, "\\\\")
		.replace(/\n/g, "\\n");
	return `CEF:0|Moltworker|SecurityBoundary|1.0|${action}|${action}|${severity}|src=${actor} requestId=${requestId} msg=${details}`;
}

/**
 * GET /api/admin/audit/export — SIEM export for D1 audit log
 *
 * Query params (Zod validated):
 * - format: "cef" | "jsonl" (default: "jsonl")
 * - since: ISO 8601 timestamp (optional)
 * - until: ISO 8601 timestamp (optional)
 * - limit: 1-10000 (default: 1000)
 */
export async function handleAuditExport(c: Context<{ Bindings: Env }>): Promise<Response> {
	const queryParsed = ExportQuerySchema.safeParse({
		format: c.req.query("format"),
		since: c.req.query("since"),
		until: c.req.query("until"),
		limit: c.req.query("limit"),
	});

	if (!queryParsed.success) {
		return c.json({ error: "Invalid query parameters", details: queryParsed.error.issues }, 400);
	}

	const { format, since, until, limit } = queryParsed.data;

	// Build query with optional time range
	let sql = "SELECT * FROM audit_log";
	const params: string[] = [];
	const conditions: string[] = [];

	if (since) {
		conditions.push("created_at >= ?");
		params.push(since);
	}
	if (until) {
		conditions.push("created_at <= ?");
		params.push(until);
	}

	if (conditions.length > 0) {
		sql += ` WHERE ${conditions.join(" AND ")}`;
	}

	sql += " ORDER BY created_at ASC LIMIT ?";
	params.push(String(limit));

	let rows: Record<string, unknown>[];
	try {
		const result = await c.env.DB.prepare(sql)
			.bind(...params)
			.all();
		rows = result.results as Record<string, unknown>[];
	} catch (err) {
		const message = err instanceof Error ? err.message : "Unknown error";
		console.error(`audit_export: D1 query failed: ${message}`);
		return c.json({ error: "Audit database unavailable" }, 503);
	}

	if (format === "cef") {
		const cefLines = rows.map(toCefLine).join("\n");
		return new Response(cefLines, {
			headers: {
				"Content-Type": "text/plain; charset=utf-8",
				"X-Export-Count": String(rows.length),
			},
		});
	}

	// JSONL format — one JSON object per line
	const jsonlLines = rows.map((row) => JSON.stringify(row)).join("\n");
	return new Response(jsonlLines, {
		headers: {
			"Content-Type": "application/x-ndjson",
			"X-Export-Count": String(rows.length),
		},
	});
}

/** Constant-time string comparison — prevents timing-based token extraction */
function timingSafeCompare(a: string, b: string): boolean {
	const encoder = new TextEncoder();
	const bufA = encoder.encode(a);
	const bufB = encoder.encode(b);
	if (bufA.byteLength !== bufB.byteLength) {
		// Still do a comparison to avoid leaking length via timing
		const dummy = new Uint8Array(bufA.byteLength);
		try {
			crypto.subtle.timingSafeEqual?.(bufA, dummy);
		} catch {
			// Ignore — just burning time
		}
		return false;
	}
	if (typeof crypto.subtle.timingSafeEqual === "function") {
		return crypto.subtle.timingSafeEqual(bufA, bufB);
	}
	// Fallback: manual constant-time XOR comparison
	let result = 0;
	for (let i = 0; i < bufA.byteLength; i++) {
		result |= (bufA[i] ?? 0) ^ (bufB[i] ?? 0);
	}
	return result === 0;
}
