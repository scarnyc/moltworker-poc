import { describe, it, expect, vi, beforeEach } from "vitest";
import { registerAllTools } from "../../src/tools/register-all";

// Register tools so validation works
beforeEach(() => {
	registerAllTools();
});

function makeDb() {
	const runMock = vi.fn().mockResolvedValue({ success: true });
	const firstMock = vi.fn().mockResolvedValue(null);
	const stmtMock = {
		bind: vi.fn().mockReturnValue({
			first: firstMock,
			run: runMock,
		}),
		first: vi.fn().mockResolvedValue({ prev_hash: null }),
		run: runMock,
	};
	return {
		prepare: vi.fn().mockReturnValue(stmtMock),
		batch: vi.fn().mockResolvedValue([{ success: true }]),
		_runMock: runMock,
		_stmtMock: stmtMock,
	};
}

describe("proposeActionPlanHandler integration", () => {
	it("creates D1 row and sends Telegram message on valid plan", async () => {
		const db = makeDb();
		const originalFetch = globalThis.fetch;
		const fetchMock = vi
			.fn()
			.mockResolvedValue(
				new Response(JSON.stringify({ ok: true, result: { message_id: 42 } }), { status: 200 }),
			);
		globalThis.fetch = fetchMock;

		try {
			const { proposeActionPlanTool } = await import("../../src/tools/action-plan");
			const result = await proposeActionPlanTool.handler(
				{
					summary: "Create and transition a Jira issue",
					steps: [{ tool: "search_jira", args: { jql: "project = MOL" } }],
				},
				{
					DB: db,
					TELEGRAM_BOT_TOKEN: "fake-bot-token",
					TELEGRAM_CHAT_ID: "12345",
					_sessionId: "tg-12345-1234567890",
				} as unknown as Record<string, unknown>,
			);

			const parsed = JSON.parse(result.content);
			expect(parsed.status).toBe("pending_confirmation");
			expect(parsed.confirmationId).toMatch(/^conf-[a-f0-9]+$/);
			expect(parsed.stepsCount).toBe(1);

			// D1 INSERT was called
			expect(db.prepare).toHaveBeenCalled();
			const insertCall = db.prepare.mock.calls.find((c: string[]) =>
				c[0]?.includes("INSERT INTO pending_confirmations"),
			);
			expect(insertCall).toBeDefined();

			// Telegram was called with inline keyboard
			expect(fetchMock).toHaveBeenCalledWith(
				expect.stringContaining("api.telegram.org"),
				expect.objectContaining({ method: "POST" }),
			);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("returns validation_failed for invalid tool in steps", async () => {
		const { proposeActionPlanTool } = await import("../../src/tools/action-plan");
		const result = await proposeActionPlanTool.handler(
			{
				summary: "Bad plan",
				steps: [{ tool: "nonexistent_tool_xyz", args: {} }],
			},
			{ DB: makeDb() } as unknown as Record<string, unknown>,
		);

		const parsed = JSON.parse(result.content);
		expect(parsed.status).toBe("validation_failed");
		expect(parsed.errors).toHaveLength(1);
		expect(parsed.errors[0].error).toContain("not found");
	});

	it("throws when D1 is not configured", async () => {
		const { proposeActionPlanTool } = await import("../../src/tools/action-plan");
		await expect(
			proposeActionPlanTool.handler(
				{
					summary: "Test",
					steps: [{ tool: "search_jira", args: { jql: "project = MOL" } }],
				},
				{} as unknown as Record<string, unknown>,
			),
		).rejects.toThrow("Action plan requires D1 database");
	});

	it("rolls back D1 row when Telegram send fails", async () => {
		const db = makeDb();
		const originalFetch = globalThis.fetch;
		globalThis.fetch = vi.fn().mockResolvedValue(new Response("error", { status: 500 }));

		try {
			const { proposeActionPlanTool } = await import("../../src/tools/action-plan");
			await expect(
				proposeActionPlanTool.handler(
					{
						summary: "Will fail Telegram",
						steps: [{ tool: "search_jira", args: { jql: "project = MOL" } }],
					},
					{
						DB: db,
						TELEGRAM_BOT_TOKEN: "fake",
						TELEGRAM_CHAT_ID: "12345",
					} as unknown as Record<string, unknown>,
				),
			).rejects.toThrow("Failed to send plan to Telegram: 500");

			// D1 DELETE was called (rollback)
			const deleteCall = db.prepare.mock.calls.find((c: string[]) =>
				c[0]?.includes("DELETE FROM pending_confirmations"),
			);
			expect(deleteCall).toBeDefined();
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("confirmation ID matches check_confirmation regex", async () => {
		const db = makeDb();
		const originalFetch = globalThis.fetch;
		globalThis.fetch = vi
			.fn()
			.mockResolvedValue(
				new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 }),
			);

		try {
			const { proposeActionPlanTool } = await import("../../src/tools/action-plan");
			const result = await proposeActionPlanTool.handler(
				{
					summary: "Test",
					steps: [{ tool: "search_jira", args: { jql: "project = MOL" } }],
				},
				{
					DB: db,
					TELEGRAM_BOT_TOKEN: "fake",
					TELEGRAM_CHAT_ID: "12345",
				} as unknown as Record<string, unknown>,
			);

			const parsed = JSON.parse(result.content);
			// Must match the check_confirmation tool's regex
			expect(parsed.confirmationId).toMatch(/^conf-[a-zA-Z0-9]+$/);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("persists verifyAfter and reportTo options in tool_args", async () => {
		const db = makeDb();
		const originalFetch = globalThis.fetch;
		globalThis.fetch = vi
			.fn()
			.mockResolvedValue(
				new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 }),
			);

		try {
			const { proposeActionPlanTool } = await import("../../src/tools/action-plan");
			await proposeActionPlanTool.handler(
				{
					summary: "Test with options",
					steps: [{ tool: "search_jira", args: { jql: "project = MOL" } }],
					verifyAfter: true,
					reportTo: "telegram",
				},
				{
					DB: db,
					TELEGRAM_BOT_TOKEN: "fake",
					TELEGRAM_CHAT_ID: "12345",
				} as unknown as Record<string, unknown>,
			);

			// Find the INSERT call and check the bound tool_args JSON
			const insertCall = db.prepare.mock.calls.find((c: string[]) =>
				c[0]?.includes("INSERT INTO pending_confirmations"),
			);
			expect(insertCall).toBeDefined();
			// The bind call should have tool_args with options
			const bindCall = db._stmtMock.bind.mock.calls.find((c: unknown[]) => {
				const toolArgsStr = c[4]; // tool_args is 5th param (0-indexed: id, request_id, session_id, tool_name, tool_args)
				if (typeof toolArgsStr !== "string") return false;
				try {
					const parsed = JSON.parse(toolArgsStr);
					return parsed.verifyAfter === true && parsed.reportTo === "telegram";
				} catch {
					return false;
				}
			});
			expect(bindCall).toBeDefined();
		} finally {
			globalThis.fetch = originalFetch;
		}
	});
});

describe("executePlan with security deps", () => {
	it("blocks step when rate limiter denies", async () => {
		const { executePlan } = await import("../../src/tools/action-plan");
		const { SessionRateLimiter } = await import("../../src/security/rate-limiter");
		const { AuditLogger } = await import("../../src/services/audit-logger");

		const rateLimiter = new SessionRateLimiter({ maxRequestsPerMinute: 0, windowMs: 60_000 });
		// Pre-fill to trigger rate limit
		rateLimiter.check("test-session");

		const result = await executePlan(
			[{ tool: "search_jira", args: { jql: "project = MOL" } }],
			{
				ATLASSIAN_EMAIL: "test@test.com",
				ATLASSIAN_API_TOKEN: "token",
				ATLASSIAN_DOMAIN: "test.atlassian.net",
			},
			new AuditLogger(makeDb() as unknown as D1Database),
			"test-req",
			undefined,
			{ rateLimiter, sessionId: "test-session" },
		);

		expect(result.steps[0]?.status).toBe("failed");
		expect(result.steps[0]?.error).toContain("Rate limited");
	});

	it("blocks step when loop guard detects repeated call", async () => {
		const { executePlan } = await import("../../src/tools/action-plan");
		const { LoopGuard } = await import("../../src/security/loop-guard");
		const { AuditLogger } = await import("../../src/services/audit-logger");

		const loopGuard = new LoopGuard({ warnThreshold: 1, blockThreshold: 2, windowMs: 60_000 });
		// Pre-fill to trigger block (same tool+args twice = block at threshold 2)
		await loopGuard.check("test-session", "search_jira", { jql: "project = MOL" });
		await loopGuard.check("test-session", "search_jira", { jql: "project = MOL" });

		const result = await executePlan(
			[{ tool: "search_jira", args: { jql: "project = MOL" } }],
			{
				ATLASSIAN_EMAIL: "test@test.com",
				ATLASSIAN_API_TOKEN: "token",
				ATLASSIAN_DOMAIN: "test.atlassian.net",
			},
			new AuditLogger(makeDb() as unknown as D1Database),
			"test-req",
			undefined,
			{ loopGuard, sessionId: "test-session" },
		);

		expect(result.steps[0]?.status).toBe("failed");
		expect(result.steps[0]?.error).toContain("loop guard");
	});

	it("executes normally without security deps (backward compat)", async () => {
		const { executePlan } = await import("../../src/tools/action-plan");
		const { AuditLogger } = await import("../../src/services/audit-logger");

		const originalFetch = globalThis.fetch;
		globalThis.fetch = vi
			.fn()
			.mockResolvedValue(new Response(JSON.stringify({ issues: [], total: 0 }), { status: 200 }));

		try {
			const result = await executePlan(
				[{ tool: "search_jira", args: { jql: "project = MOL" } }],
				{
					ATLASSIAN_EMAIL: "test@test.com",
					ATLASSIAN_API_TOKEN: "token",
					ATLASSIAN_DOMAIN: "test.atlassian.net",
				},
				new AuditLogger(makeDb() as unknown as D1Database),
				"test-req",
			);

			expect(result.steps[0]?.status).toBe("success");
		} finally {
			globalThis.fetch = originalFetch;
		}
	});
});
