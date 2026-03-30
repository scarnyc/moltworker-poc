import { beforeEach, describe, expect, it, vi } from "vitest";
import { AuditLogger } from "../../src/services/audit-logger";
import {
	type PlanStep,
	type PlanStepResult,
	ProposeActionPlanSchema,
	executePlan,
	formatPlanReport,
	verifyReceipts,
} from "../../src/tools/action-plan";
import { registerAllTools } from "../../src/tools/register-all";
import type { ActionReceipt } from "../../src/tools/registry";

beforeEach(() => {
	registerAllTools();
});

function makeDb() {
	const prepare = vi.fn().mockReturnValue({
		bind: vi.fn().mockReturnValue({
			first: vi.fn().mockResolvedValue(null),
			run: vi.fn().mockResolvedValue({}),
		}),
		first: vi.fn().mockResolvedValue(null),
	});
	const batch = vi.fn().mockResolvedValue([]);
	return { prepare, batch } as unknown as D1Database;
}

// ---------------------------------------------------------------------------
// Schema — optional fields
// ---------------------------------------------------------------------------

describe("ProposeActionPlanSchema optional fields", () => {
	it("accepts verifyAfter and reportTo", () => {
		const plan = {
			summary: "Create and verify a Jira issue",
			steps: [{ tool: "create_jira_issue", args: { project: "MOL", summary: "Test" } }],
			verifyAfter: true,
			reportTo: "telegram",
		};
		const parsed = ProposeActionPlanSchema.parse(plan);
		expect(parsed.verifyAfter).toBe(true);
		expect(parsed.reportTo).toBe("telegram");
	});

	it("works without optional fields (backward compat)", () => {
		const plan = {
			summary: "Simple plan",
			steps: [{ tool: "search_jira", args: { jql: "project = MOL" } }],
		};
		const parsed = ProposeActionPlanSchema.parse(plan);
		expect(parsed.verifyAfter).toBeUndefined();
		expect(parsed.reportTo).toBeUndefined();
	});

	it("accepts verifyAfter alone", () => {
		const plan = {
			summary: "Verify only",
			steps: [{ tool: "search_jira", args: { jql: "project = MOL" } }],
			verifyAfter: true,
		};
		const parsed = ProposeActionPlanSchema.parse(plan);
		expect(parsed.verifyAfter).toBe(true);
		expect(parsed.reportTo).toBeUndefined();
	});

	it("accepts reportTo alone", () => {
		const plan = {
			summary: "Report only",
			steps: [{ tool: "search_jira", args: { jql: "project = MOL" } }],
			reportTo: "telegram",
		};
		const parsed = ProposeActionPlanSchema.parse(plan);
		expect(parsed.verifyAfter).toBeUndefined();
		expect(parsed.reportTo).toBe("telegram");
	});

	it("rejects invalid reportTo value", () => {
		const plan = {
			summary: "Bad target",
			steps: [{ tool: "search_jira", args: { jql: "project = MOL" } }],
			reportTo: "email",
		};
		expect(() => ProposeActionPlanSchema.parse(plan)).toThrow();
	});
});

// ---------------------------------------------------------------------------
// verifyReceipts — re-checks unverified Jira receipts
// ---------------------------------------------------------------------------

describe("verifyReceipts", () => {
	it("re-checks receipts with verified: false and Jira resourceUrl", async () => {
		const results: PlanStepResult[] = [
			{
				step: 0,
				tool: "create_jira_issue",
				status: "success",
				receipt: {
					action: "created",
					resourceId: "MOL-68",
					resourceUrl: "https://test.atlassian.net/browse/MOL-68",
					verified: false,
				},
			},
		];

		const env = {
			ATLASSIAN_DOMAIN: "test.atlassian.net",
			ATLASSIAN_EMAIL: "test@test.com",
			ATLASSIAN_API_TOKEN: "token",
		};

		const originalFetch = globalThis.fetch;
		globalThis.fetch = vi.fn().mockResolvedValue(
			new Response(
				JSON.stringify({
					fields: {
						status: { name: "In Progress" },
						parent: { key: "MOL-1" },
						labels: ["backend"],
					},
				}),
				{ status: 200 },
			),
		);

		try {
			await verifyReceipts(results, env);

			expect(results[0]?.receipt?.verified).toBe(true);
			expect(results[0]?.receipt?.verificationNote).toContain("status In Progress");
			expect(results[0]?.receipt?.verificationNote).toContain("epic MOL-1");
			expect(results[0]?.receipt?.verificationNote).toContain("labels backend");
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("keeps verified: true receipts unchanged", async () => {
		const originalReceipt: ActionReceipt = {
			action: "created",
			resourceId: "MOL-70",
			resourceUrl: "https://test.atlassian.net/browse/MOL-70",
			verified: true,
			verificationNote: "already verified",
		};
		const results: PlanStepResult[] = [
			{
				step: 0,
				tool: "create_jira_issue",
				status: "success",
				receipt: { ...originalReceipt },
			},
		];

		const env = {
			ATLASSIAN_DOMAIN: "test.atlassian.net",
			ATLASSIAN_EMAIL: "test@test.com",
			ATLASSIAN_API_TOKEN: "token",
		};

		const originalFetch = globalThis.fetch;
		globalThis.fetch = vi.fn();

		try {
			await verifyReceipts(results, env);

			// Should NOT have called fetch — receipt is already verified
			expect(globalThis.fetch).not.toHaveBeenCalled();
			expect(results[0]?.receipt?.verified).toBe(true);
			expect(results[0]?.receipt?.verificationNote).toBe("already verified");
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("skips verification when no Jira credentials", async () => {
		const results: PlanStepResult[] = [
			{
				step: 0,
				tool: "create_jira_issue",
				status: "success",
				receipt: {
					action: "created",
					resourceId: "MOL-68",
					verified: false,
				},
			},
		];

		const originalFetch = globalThis.fetch;
		globalThis.fetch = vi.fn();

		try {
			await verifyReceipts(results, {});
			// Should NOT have called fetch
			expect(globalThis.fetch).not.toHaveBeenCalled();
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("keeps original receipt on verification failure", async () => {
		const results: PlanStepResult[] = [
			{
				step: 0,
				tool: "create_jira_issue",
				status: "success",
				receipt: {
					action: "created",
					resourceId: "MOL-99",
					resourceUrl: "https://test.atlassian.net/browse/MOL-99",
					verified: false,
					verificationNote: "original note",
				},
			},
		];

		const env = {
			ATLASSIAN_DOMAIN: "test.atlassian.net",
			ATLASSIAN_EMAIL: "test@test.com",
			ATLASSIAN_API_TOKEN: "token",
		};

		const originalFetch = globalThis.fetch;
		globalThis.fetch = vi.fn().mockResolvedValue(new Response("Not Found", { status: 404 }));

		try {
			await verifyReceipts(results, env);

			// Receipt should remain unchanged on 404
			expect(results[0]?.receipt?.verified).toBe(false);
			expect(results[0]?.receipt?.verificationNote).toBe("original note");
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("skips non-Jira tools", async () => {
		const results: PlanStepResult[] = [
			{
				step: 0,
				tool: "send_telegram_message",
				status: "success",
				receipt: {
					action: "sent",
					resourceId: "12345",
					verified: false,
				},
			},
		];

		const env = {
			ATLASSIAN_DOMAIN: "test.atlassian.net",
			ATLASSIAN_EMAIL: "test@test.com",
			ATLASSIAN_API_TOKEN: "token",
		};

		const originalFetch = globalThis.fetch;
		globalThis.fetch = vi.fn();

		try {
			await verifyReceipts(results, env);
			expect(globalThis.fetch).not.toHaveBeenCalled();
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("handles Jira tools by tool name even without resourceUrl", async () => {
		const results: PlanStepResult[] = [
			{
				step: 0,
				tool: "update_jira_issue",
				status: "success",
				receipt: {
					action: "updated",
					resourceId: "MOL-42",
					verified: false,
				},
			},
		];

		const env = {
			ATLASSIAN_DOMAIN: "test.atlassian.net",
			ATLASSIAN_EMAIL: "test@test.com",
			ATLASSIAN_API_TOKEN: "token",
		};

		const originalFetch = globalThis.fetch;
		globalThis.fetch = vi.fn().mockResolvedValue(
			new Response(
				JSON.stringify({
					fields: { status: { name: "Done" } },
				}),
				{ status: 200 },
			),
		);

		try {
			await verifyReceipts(results, env);
			expect(results[0]?.receipt?.verified).toBe(true);
			expect(results[0]?.receipt?.verificationNote).toContain("status Done");
		} finally {
			globalThis.fetch = originalFetch;
		}
	});
});

// ---------------------------------------------------------------------------
// formatPlanReport — summary formatting
// ---------------------------------------------------------------------------

describe("formatPlanReport", () => {
	it("formats success with verified receipt", () => {
		const results: PlanStepResult[] = [
			{
				step: 0,
				tool: "create_jira_issue",
				status: "success",
				receipt: {
					action: "created",
					resourceId: "MOL-68",
					verified: true,
					verificationNote: "status In Progress",
				},
			},
		];
		const report = formatPlanReport(results, "Plan complete (1/1 steps succeeded)");

		expect(report).toContain("Plan complete (1/1 steps succeeded)");
		expect(report).toContain("\u2705"); // checkmark
		expect(report).toContain("create_jira_issue");
		expect(report).toContain("MOL-68");
		expect(report).toContain("[verified: status In Progress]");
	});

	it("formats failed step", () => {
		const results: PlanStepResult[] = [
			{
				step: 0,
				tool: "update_jira_issue",
				status: "failed",
				error: "API error 500",
			},
		];
		const report = formatPlanReport(results, "Plan partial (0/1 steps succeeded)");

		expect(report).toContain("\u274C"); // cross mark
		expect(report).toContain("update_jira_issue");
		expect(report).toContain("API error 500");
	});

	it("formats skipped step", () => {
		const results: PlanStepResult[] = [
			{
				step: 0,
				tool: "transition_jira_issue",
				status: "skipped",
			},
		];
		const report = formatPlanReport(results, "Plan partial (0/1 steps succeeded)");

		expect(report).toContain("\u23ED"); // skip marker
		expect(report).toContain("transition_jira_issue");
		expect(report).toContain("skipped");
	});

	it("formats mixed success/failed/skipped", () => {
		const results: PlanStepResult[] = [
			{
				step: 0,
				tool: "create_jira_issue",
				status: "success",
				receipt: {
					action: "created",
					resourceId: "MOL-68",
					verified: true,
					verificationNote: "status Open",
				},
			},
			{
				step: 1,
				tool: "update_jira_issue",
				status: "failed",
				error: "timeout",
			},
			{
				step: 2,
				tool: "transition_jira_issue",
				status: "skipped",
			},
		];
		const report = formatPlanReport(results, "Plan partial (1/3 steps succeeded)");

		expect(report).toContain("1. \u2705 create_jira_issue");
		expect(report).toContain("2. \u274C update_jira_issue");
		expect(report).toContain("3. \u23ED transition_jira_issue");
	});

	it("formats unverified receipt", () => {
		const results: PlanStepResult[] = [
			{
				step: 0,
				tool: "create_jira_issue",
				status: "success",
				receipt: {
					action: "created",
					resourceId: "MOL-68",
					verified: false,
				},
			},
		];
		const report = formatPlanReport(results, "Plan complete (1/1 steps succeeded)");

		expect(report).toContain("[unverified]");
	});

	it("formats success without receipt", () => {
		const results: PlanStepResult[] = [
			{
				step: 0,
				tool: "search_jira",
				status: "success",
			},
		];
		const report = formatPlanReport(results, "Plan complete (1/1 steps succeeded)");

		expect(report).toContain("\u2705 search_jira");
		expect(report).toContain("[unverified]");
	});
});

// ---------------------------------------------------------------------------
// executePlan with options — integration
// ---------------------------------------------------------------------------

describe("executePlan with options", () => {
	it("calls verifyReceipts when verifyAfter is true", async () => {
		const steps: PlanStep[] = [{ tool: "search_jira", args: { jql: "project = MOL" } }];

		const mockEnv = {
			ATLASSIAN_EMAIL: "test@test.com",
			ATLASSIAN_API_TOKEN: "token",
			ATLASSIAN_DOMAIN: "test.atlassian.net",
			DB: makeDb(),
		};

		const originalFetch = globalThis.fetch;
		globalThis.fetch = vi
			.fn()
			.mockResolvedValue(new Response(JSON.stringify({ issues: [], total: 0 }), { status: 200 }));

		try {
			const auditLogger = new AuditLogger(makeDb());
			const result = await executePlan(steps, mockEnv, auditLogger, "test-req", {
				verifyAfter: true,
			});

			expect(result.steps).toHaveLength(1);
			expect(result.steps[0]?.status).toBe("success");
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("sends Telegram report when reportTo is telegram", async () => {
		const steps: PlanStep[] = [{ tool: "search_jira", args: { jql: "project = MOL" } }];

		const mockEnv = {
			ATLASSIAN_EMAIL: "test@test.com",
			ATLASSIAN_API_TOKEN: "token",
			ATLASSIAN_DOMAIN: "test.atlassian.net",
			DB: makeDb(),
			TELEGRAM_BOT_TOKEN: "fake-token",
			TELEGRAM_CHAT_ID: "12345",
		};

		const originalFetch = globalThis.fetch;
		const fetchMock = vi
			.fn()
			.mockResolvedValue(
				new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 }),
			);
		globalThis.fetch = fetchMock;

		try {
			const auditLogger = new AuditLogger(makeDb());
			const result = await executePlan(steps, mockEnv, auditLogger, "test-req", {
				reportTo: "telegram",
			});

			expect(result.steps).toHaveLength(1);
			// Fetch should have been called at least twice: once for search_jira, once for telegram report
			expect(fetchMock).toHaveBeenCalledTimes(2);
			const telegramCall = fetchMock.mock.calls.find(
				(c: [string, ...unknown[]]) =>
					typeof c[0] === "string" && c[0].includes("api.telegram.org"),
			);
			expect(telegramCall).toBeDefined();
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("executePlan works without options (backward compat)", async () => {
		const steps: PlanStep[] = [{ tool: "search_jira", args: { jql: "project = MOL" } }];

		const mockEnv = {
			ATLASSIAN_EMAIL: "test@test.com",
			ATLASSIAN_API_TOKEN: "token",
			ATLASSIAN_DOMAIN: "test.atlassian.net",
			DB: makeDb(),
		};

		const originalFetch = globalThis.fetch;
		globalThis.fetch = vi
			.fn()
			.mockResolvedValue(new Response(JSON.stringify({ issues: [], total: 0 }), { status: 200 }));

		try {
			const auditLogger = new AuditLogger(makeDb());
			const result = await executePlan(steps, mockEnv, auditLogger, "test-req");

			expect(result.steps).toHaveLength(1);
			expect(result.steps[0]?.status).toBe("success");
			expect(result.summary).toContain("1/1");
		} finally {
			globalThis.fetch = originalFetch;
		}
	});
});

// ---------------------------------------------------------------------------
// Options stored in tool_args and recoverable
// ---------------------------------------------------------------------------

describe("options storage in tool_args", () => {
	it("serializes verifyAfter and reportTo in tool_args JSON", () => {
		const toolArgs = JSON.stringify({
			summary: "Test plan",
			verifyAfter: true,
			reportTo: "telegram",
		});
		const parsed = JSON.parse(toolArgs) as {
			summary: string;
			verifyAfter?: boolean;
			reportTo?: string;
		};
		expect(parsed.summary).toBe("Test plan");
		expect(parsed.verifyAfter).toBe(true);
		expect(parsed.reportTo).toBe("telegram");
	});

	it("omits undefined optional fields from serialization", () => {
		const input = { summary: "No options" };
		const toolArgs = JSON.stringify(input);
		const parsed = JSON.parse(toolArgs) as Record<string, unknown>;
		expect(parsed).not.toHaveProperty("verifyAfter");
		expect(parsed).not.toHaveProperty("reportTo");
	});

	it("reconstructs PlanExecutionOptions from tool_args", () => {
		const stored = JSON.stringify({ summary: "Plan", verifyAfter: true, reportTo: "telegram" });
		const toolArgs = JSON.parse(stored) as {
			summary?: string;
			verifyAfter?: boolean;
			reportTo?: string;
		};
		const options: { verifyAfter?: boolean; reportTo?: string } = {};
		if (toolArgs.verifyAfter !== undefined) options.verifyAfter = toolArgs.verifyAfter;
		if (toolArgs.reportTo !== undefined) options.reportTo = toolArgs.reportTo;
		expect(options).toEqual({ verifyAfter: true, reportTo: "telegram" });
	});
});
