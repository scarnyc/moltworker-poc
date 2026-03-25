import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import {
	CEF_SEVERITY,
	adminAuth,
	handleAuditExport,
	toCefLine,
} from "../../src/handlers/audit-export";
import type { Env } from "../../src/types";

// Sample audit rows for testing
const sampleRows = [
	{
		request_id: "req-001",
		action: "mcp_tool_call",
		actor: "sandbox",
		details: "tool=echo args={message:'hello'}",
		created_at: "2026-03-19T10:00:00Z",
		prev_hash: "0000000000000000",
		entry_hash: "abc123def456",
	},
	{
		request_id: "req-002",
		action: "injection_blocked",
		actor: "sandbox",
		details: "Prompt injection detected in tool args",
		created_at: "2026-03-19T10:01:00Z",
		prev_hash: "abc123def456",
		entry_hash: "def456ghi789",
	},
	{
		request_id: "req-003",
		action: "tool_denied",
		actor: "sandbox",
		details: "Tool blocked by policy",
		created_at: "2026-03-19T10:02:00Z",
		prev_hash: "def456ghi789",
		entry_hash: "ghi789jkl012",
	},
];

function createMockDb(rows: Record<string, unknown>[] = sampleRows) {
	return {
		prepare: vi.fn().mockReturnValue({
			bind: vi.fn().mockReturnValue({
				all: vi.fn().mockResolvedValue({ results: rows }),
			}),
		}),
	};
}

function createTestApp(env: Partial<Env>) {
	const app = new Hono<{ Bindings: Env }>();
	app.get("/api/admin/audit/export", adminAuth(), handleAuditExport);
	return { app, env: env as Env };
}

function exportRequest(query = "", token = "admin-secret-key"): Request {
	return new Request(`http://localhost/api/admin/audit/export${query ? `?${query}` : ""}`, {
		method: "GET",
		headers: {
			Authorization: `Bearer ${token}`,
		},
	});
}

describe("Audit Export Handler", () => {
	// --- Format tests ---

	it("JSONL format returns correct content-type (application/x-ndjson)", async () => {
		const { app, env } = createTestApp({
			ADMIN_API_KEY: "admin-secret-key",
			DB: createMockDb() as unknown as D1Database,
		});

		const res = await app.request(exportRequest("format=jsonl"), undefined, env);

		expect(res.status).toBe(200);
		expect(res.headers.get("Content-Type")).toBe("application/x-ndjson");
	});

	it("JSONL format returns one JSON object per line", async () => {
		const { app, env } = createTestApp({
			ADMIN_API_KEY: "admin-secret-key",
			DB: createMockDb() as unknown as D1Database,
		});

		const res = await app.request(exportRequest("format=jsonl"), undefined, env);
		const body = await res.text();
		const lines = body.split("\n");

		expect(lines).toHaveLength(3);
		for (const line of lines) {
			expect(() => JSON.parse(line)).not.toThrow();
		}
		// Verify first line matches first row
		const parsed = JSON.parse(lines[0]);
		expect(parsed.request_id).toBe("req-001");
		expect(parsed.action).toBe("mcp_tool_call");
	});

	it("CEF format returns correct content-type (text/plain)", async () => {
		const { app, env } = createTestApp({
			ADMIN_API_KEY: "admin-secret-key",
			DB: createMockDb() as unknown as D1Database,
		});

		const res = await app.request(exportRequest("format=cef"), undefined, env);

		expect(res.status).toBe(200);
		expect(res.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
	});

	it("CEF format has correct severity mapping", async () => {
		const { app, env } = createTestApp({
			ADMIN_API_KEY: "admin-secret-key",
			DB: createMockDb() as unknown as D1Database,
		});

		const res = await app.request(exportRequest("format=cef"), undefined, env);
		const body = await res.text();
		const lines = body.split("\n");

		// mcp_tool_call = severity 3
		expect(lines[0]).toContain("|3|");
		// injection_blocked = severity 9
		expect(lines[1]).toContain("|9|");
		// tool_denied = severity 7
		expect(lines[2]).toContain("|7|");

		// Also verify CEF_SEVERITY mapping directly
		expect(CEF_SEVERITY.injection_blocked).toBe(9);
		expect(CEF_SEVERITY.result_injection_blocked).toBe(9);
		expect(CEF_SEVERITY.tool_denied).toBe(7);
		expect(CEF_SEVERITY.injection_flagged).toBe(5);
		expect(CEF_SEVERITY.result_injection_flagged).toBe(5);
		expect(CEF_SEVERITY.mcp_tool_call).toBe(3);
	});

	// --- Auth tests ---

	it("returns 401 without authorization token", async () => {
		const { app, env } = createTestApp({
			ADMIN_API_KEY: "admin-secret-key",
			DB: createMockDb() as unknown as D1Database,
		});

		const req = new Request("http://localhost/api/admin/audit/export", {
			method: "GET",
		});
		const res = await app.request(req, undefined, env);

		expect(res.status).toBe(401);
		const json = (await res.json()) as Record<string, unknown>;
		expect(json.error).toBe("Authorization required");
	});

	it("returns 401 with wrong admin token", async () => {
		const { app, env } = createTestApp({
			ADMIN_API_KEY: "admin-secret-key",
			DB: createMockDb() as unknown as D1Database,
		});

		const res = await app.request(exportRequest("", "wrong-token"), undefined, env);

		expect(res.status).toBe(401);
		const json = (await res.json()) as Record<string, unknown>;
		expect(json.error).toBe("Invalid admin token");
	});

	it("returns 503 when ADMIN_API_KEY is not configured", async () => {
		const { app, env } = createTestApp({
			DB: createMockDb() as unknown as D1Database,
		});

		const res = await app.request(exportRequest(), undefined, env);

		expect(res.status).toBe(503);
		const json = (await res.json()) as Record<string, unknown>;
		expect(json.error).toBe("Admin API not configured");
	});

	// --- Query parameter tests ---

	it("time range filtering with since/until params", async () => {
		const mockDb = createMockDb();
		const { app, env } = createTestApp({
			ADMIN_API_KEY: "admin-secret-key",
			DB: mockDb as unknown as D1Database,
		});

		const since = "2026-03-19T10:00:00Z";
		const until = "2026-03-19T10:02:00Z";
		const res = await app.request(
			exportRequest(`since=${encodeURIComponent(since)}&until=${encodeURIComponent(until)}`),
			undefined,
			env,
		);

		expect(res.status).toBe(200);
		// Verify the SQL was called with time range params
		const prepareCalls = mockDb.prepare.mock.calls;
		expect(prepareCalls[0][0]).toContain("WHERE");
		expect(prepareCalls[0][0]).toContain("created_at >= ?");
		expect(prepareCalls[0][0]).toContain("created_at <= ?");
	});

	it("limit enforcement is passed to SQL query", async () => {
		const mockDb = createMockDb([]);
		const { app, env } = createTestApp({
			ADMIN_API_KEY: "admin-secret-key",
			DB: mockDb as unknown as D1Database,
		});

		const res = await app.request(exportRequest("limit=5"), undefined, env);

		expect(res.status).toBe(200);
		// Verify limit was passed in bind params
		const bindCall = mockDb.prepare.mock.results[0]?.value.bind;
		expect(bindCall).toHaveBeenCalledWith("5");
	});

	it("hash chain fields (prev_hash, entry_hash) preserved in JSONL output", async () => {
		const { app, env } = createTestApp({
			ADMIN_API_KEY: "admin-secret-key",
			DB: createMockDb() as unknown as D1Database,
		});

		const res = await app.request(exportRequest("format=jsonl"), undefined, env);
		const body = await res.text();
		const lines = body.split("\n");
		const firstRow = JSON.parse(lines[0]);

		expect(firstRow.prev_hash).toBe("0000000000000000");
		expect(firstRow.entry_hash).toBe("abc123def456");
	});

	it("invalid query params return 400", async () => {
		const { app, env } = createTestApp({
			ADMIN_API_KEY: "admin-secret-key",
			DB: createMockDb() as unknown as D1Database,
		});

		// Invalid format value
		const res = await app.request(exportRequest("format=xml"), undefined, env);

		expect(res.status).toBe(400);
		const json = (await res.json()) as Record<string, unknown>;
		expect(json.error).toBe("Invalid query parameters");
	});
});

// --- Pure function unit tests ---

describe("toCefLine", () => {
	it("produces valid CEF format string", () => {
		const line = toCefLine({
			action: "injection_blocked",
			actor: "sandbox",
			request_id: "req-abc",
			details: "Detected injection attempt",
		});

		expect(line).toBe(
			"CEF:0|Moltworker|SecurityBoundary|1.0|injection_blocked|injection_blocked|9|src=sandbox requestId=req-abc msg=Detected injection attempt",
		);
	});

	it("escapes backslashes and newlines in details", () => {
		const line = toCefLine({
			action: "mcp_tool_call",
			actor: "sandbox",
			request_id: "req-xyz",
			details: "line1\nline2\\end",
		});

		expect(line).toContain("msg=line1\\nline2\\\\end");
	});

	it("defaults to severity 3 for unknown actions", () => {
		const line = toCefLine({
			action: "unknown_action",
			actor: "sandbox",
			request_id: "req-000",
			details: "",
		});

		expect(line).toContain("|3|");
	});
});
