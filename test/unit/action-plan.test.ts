import { describe, it, expect, vi, beforeEach } from "vitest";
import {
	ProposeActionPlanSchema,
	validatePlanSteps,
	formatPlanForTelegram,
	executePlan,
	type PlanStep,
} from "../../src/tools/action-plan";
import { registerAllTools } from "../../src/tools/register-all";
import { AuditLogger } from "../../src/services/audit-logger";

// Register all tools so getTool() works in validation
beforeEach(() => {
	registerAllTools();
});

// ---------------------------------------------------------------------------
// Schema validation
// ---------------------------------------------------------------------------

describe("ProposeActionPlanSchema", () => {
	it("accepts valid plan with 1-5 steps", () => {
		const plan = {
			summary: "Create and transition a Jira issue",
			steps: [
				{ tool: "create_jira_issue", args: { project: "MOL", summary: "Test" } },
				{
					tool: "transition_jira_issue",
					args: { issueKey: "MOL-99", transitionName: "In Progress" },
				},
			],
		};
		expect(() => ProposeActionPlanSchema.parse(plan)).not.toThrow();
	});

	it("rejects empty steps array", () => {
		expect(() => ProposeActionPlanSchema.parse({ summary: "Empty", steps: [] })).toThrow();
	});

	it("rejects more than 5 steps", () => {
		const steps = Array.from({ length: 6 }, (_, i) => ({
			tool: `tool_${i}`,
			args: {},
		}));
		expect(() => ProposeActionPlanSchema.parse({ summary: "Too many", steps })).toThrow();
	});

	it("rejects missing summary", () => {
		expect(() => ProposeActionPlanSchema.parse({ steps: [{ tool: "a", args: {} }] })).toThrow();
	});
});

// ---------------------------------------------------------------------------
// Plan validation
// ---------------------------------------------------------------------------

describe("validatePlanSteps", () => {
	it("returns no errors for valid steps", () => {
		const steps: PlanStep[] = [{ tool: "search_jira", args: { jql: "project = MOL" } }];
		expect(validatePlanSteps(steps)).toEqual([]);
	});

	it("catches unknown tool", () => {
		const steps: PlanStep[] = [{ tool: "nonexistent_tool", args: {} }];
		const errors = validatePlanSteps(steps);
		expect(errors).toHaveLength(1);
		expect(errors[0]?.error).toContain("not found");
	});

	it("catches invalid args", () => {
		const steps: PlanStep[] = [
			{ tool: "search_jira", args: { jql: "" } }, // jql requires min 1 char
		];
		const errors = validatePlanSteps(steps);
		expect(errors).toHaveLength(1);
		expect(errors[0]?.error).toContain("Invalid args");
	});

	it("returns multiple errors for multiple invalid steps", () => {
		const steps: PlanStep[] = [
			{ tool: "nonexistent_tool", args: {} },
			{ tool: "search_jira", args: { jql: "" } },
		];
		const errors = validatePlanSteps(steps);
		expect(errors).toHaveLength(2);
	});
});

// ---------------------------------------------------------------------------
// Telegram formatting
// ---------------------------------------------------------------------------

describe("formatPlanForTelegram", () => {
	it("formats plan with numbered steps", () => {
		const result = formatPlanForTelegram("Create ticket", [
			{ tool: "create_jira_issue", args: { project: "MOL", summary: "Test" } },
		]);
		expect(result).toContain("Action Plan");
		expect(result).toContain("1 steps");
		expect(result).toContain("create_jira_issue");
		expect(result).toContain("Create ticket");
	});

	it("limits arg preview to 3 entries", () => {
		const result = formatPlanForTelegram("Test", [
			{
				tool: "update_jira_issue",
				args: { issueKey: "MOL-1", fields: { a: 1, b: 2, c: 3, d: 4 } },
			},
		]);
		// Should show at most 3 arg entries
		const argMatches = result.match(/=/g);
		expect(argMatches?.length ?? 0).toBeLessThanOrEqual(3);
	});
});

// ---------------------------------------------------------------------------
// Plan execution
// ---------------------------------------------------------------------------

describe("executePlan", () => {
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

	it("executes all steps sequentially on success", async () => {
		const steps: PlanStep[] = [{ tool: "search_jira", args: { jql: "project = MOL" } }];

		const mockEnv = {
			ATLASSIAN_EMAIL: "test@test.com",
			ATLASSIAN_API_TOKEN: "token",
			ATLASSIAN_DOMAIN: "test.atlassian.net",
			DB: makeDb(),
		};

		// Mock fetch for Jira API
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

	it("stops on failure and skips remaining steps", async () => {
		const steps: PlanStep[] = [
			{ tool: "search_jira", args: { jql: "project = MOL" } },
			{ tool: "search_jira", args: { jql: "project = MOL" } },
		];

		const mockEnv = {
			ATLASSIAN_EMAIL: "test@test.com",
			ATLASSIAN_API_TOKEN: "token",
			ATLASSIAN_DOMAIN: "test.atlassian.net",
			DB: makeDb(),
		};

		// First call fails
		const originalFetch = globalThis.fetch;
		globalThis.fetch = vi
			.fn()
			.mockResolvedValueOnce(new Response("error", { status: 500, statusText: "Server Error" }));

		try {
			const auditLogger = new AuditLogger(makeDb());
			const result = await executePlan(steps, mockEnv, auditLogger, "test-req");

			expect(result.steps).toHaveLength(2);
			expect(result.steps[0]?.status).toBe("failed");
			expect(result.steps[1]?.status).toBe("skipped");
			expect(result.summary).toContain("0/2");
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("handles unknown tool in step", async () => {
		const steps: PlanStep[] = [{ tool: "nonexistent", args: {} }];

		const auditLogger = new AuditLogger(makeDb());
		const result = await executePlan(steps, {}, auditLogger, "test-req");

		expect(result.steps[0]?.status).toBe("failed");
		expect(result.steps[0]?.error).toContain("not found");
	});

	it("audits each step execution", async () => {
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
			const auditDb = makeDb();
			const auditLogger = new AuditLogger(auditDb);
			await executePlan(steps, mockEnv, auditLogger, "test-req");

			// Audit logger should have been called for the step
			expect(auditDb.prepare).toHaveBeenCalled();
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("returns receipts from successful steps", async () => {
		// Use mem_search which doesn't need external API
		const steps: PlanStep[] = [{ tool: "mem_search", args: { query: "test" } }];

		const mockDb = makeDb();
		// mem_search queries D1 — mock the FTS query
		(mockDb.prepare as ReturnType<typeof vi.fn>).mockReturnValue({
			bind: vi.fn().mockReturnValue({
				all: vi.fn().mockResolvedValue({ results: [] }),
				first: vi.fn().mockResolvedValue(null),
				run: vi.fn().mockResolvedValue({}),
			}),
			first: vi.fn().mockResolvedValue(null),
		});

		const mockEnv = { DB: mockDb };
		const auditLogger = new AuditLogger(makeDb());
		const result = await executePlan(steps, mockEnv, auditLogger, "test-req");

		expect(result.steps).toHaveLength(1);
		expect(result.steps[0]?.status).toBe("success");
	});
});
