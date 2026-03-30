import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { DEFAULT_TOOL_BUDGETS } from "../../src/session/types";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Get a fresh DO stub keyed by name (each test uses a unique name for isolation). */
function getStub(name: string) {
	const id = env.SESSIONS_DO.idFromName(name);
	return env.SESSIONS_DO.get(id);
}

/** Send an RPC request to a DO stub and parse the JSON response. */
async function rpc(stub: DurableObjectStub, method: string, params: Record<string, unknown> = {}) {
	const res = await stub.fetch(
		new Request("https://do/rpc", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ method, params }),
		}),
	);
	return { status: res.status, body: await res.json() };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("SessionDO tool budgets", () => {
	// -----------------------------------------------------------------------
	// DEFAULT_TOOL_BUDGETS constant
	// -----------------------------------------------------------------------

	describe("DEFAULT_TOOL_BUDGETS", () => {
		it("has expected tools", () => {
			expect(DEFAULT_TOOL_BUDGETS).toHaveProperty("create_jira_issue");
			expect(DEFAULT_TOOL_BUDGETS).toHaveProperty("transition_jira_issue");
			expect(DEFAULT_TOOL_BUDGETS).toHaveProperty("update_jira_issue");
			expect(DEFAULT_TOOL_BUDGETS).toHaveProperty("rank_jira_issue");
			expect(DEFAULT_TOOL_BUDGETS).toHaveProperty("send_email");
			expect(DEFAULT_TOOL_BUDGETS).toHaveProperty("create_calendar_event");
			expect(DEFAULT_TOOL_BUDGETS).toHaveProperty("send_telegram_message");
			expect(DEFAULT_TOOL_BUDGETS).toHaveProperty("git_push");
			expect(DEFAULT_TOOL_BUDGETS).toHaveProperty("delegate_code_task");
			expect(DEFAULT_TOOL_BUDGETS).toHaveProperty("batch_web_action");
			expect(DEFAULT_TOOL_BUDGETS).toHaveProperty("propose_action_plan");
		});

		it("all budgets are positive integers", () => {
			for (const [tool, limit] of Object.entries(DEFAULT_TOOL_BUDGETS)) {
				expect(limit, `${tool} budget should be > 0`).toBeGreaterThan(0);
				expect(Number.isInteger(limit), `${tool} budget should be an integer`).toBe(true);
			}
		});

		it("does not include read-only tools", () => {
			expect(DEFAULT_TOOL_BUDGETS).not.toHaveProperty("brave_search");
			expect(DEFAULT_TOOL_BUDGETS).not.toHaveProperty("search_jira");
			expect(DEFAULT_TOOL_BUDGETS).not.toHaveProperty("mem_search");
			expect(DEFAULT_TOOL_BUDGETS).not.toHaveProperty("google_gmail_list");
		});
	});

	// -----------------------------------------------------------------------
	// checkBudget
	// -----------------------------------------------------------------------

	describe("checkBudget", () => {
		it("allows within limit on fresh session", async () => {
			const stub = getStub("budget-check-fresh");
			const { status, body } = await rpc(stub, "checkBudget", {
				sessionId: "sess-fresh",
				toolName: "create_jira_issue",
				budgetLimit: 5,
			});

			expect(status).toBe(200);
			expect(body).toEqual({ allowed: true, remaining: 5, limit: 5 });
		});

		it("returns unlimited for tools with zero budget", async () => {
			const stub = getStub("budget-check-unlimited");
			const { status, body } = await rpc(stub, "checkBudget", {
				sessionId: "sess-unlimited",
				toolName: "brave_search",
				budgetLimit: 0,
			});

			expect(status).toBe(200);
			expect(body).toEqual({ allowed: true, remaining: -1, limit: -1 });
		});

		it("returns unlimited for negative budget", async () => {
			const stub = getStub("budget-check-negative");
			const { status, body } = await rpc(stub, "checkBudget", {
				sessionId: "sess-neg",
				toolName: "some_tool",
				budgetLimit: -1,
			});

			expect(status).toBe(200);
			expect(body).toEqual({ allowed: true, remaining: -1, limit: -1 });
		});

		it("blocks at exact limit", async () => {
			const stub = getStub("budget-check-at-limit");

			// Consume budget up to limit (limit = 2)
			await rpc(stub, "consumeBudget", {
				sessionId: "sess-limit",
				toolName: "git_push",
				budgetLimit: 2,
			});
			await rpc(stub, "consumeBudget", {
				sessionId: "sess-limit",
				toolName: "git_push",
				budgetLimit: 2,
			});

			// Check: should be exhausted
			const { status, body } = await rpc(stub, "checkBudget", {
				sessionId: "sess-limit",
				toolName: "git_push",
				budgetLimit: 2,
			});

			expect(status).toBe(200);
			expect(body).toEqual({ allowed: false, remaining: 0, limit: 2 });
		});

		it("allows when under limit after some consumption", async () => {
			const stub = getStub("budget-check-under");

			// Consume 1 of 3
			await rpc(stub, "consumeBudget", {
				sessionId: "sess-under",
				toolName: "send_email",
				budgetLimit: 3,
			});

			const { status, body } = await rpc(stub, "checkBudget", {
				sessionId: "sess-under",
				toolName: "send_email",
				budgetLimit: 3,
			});

			expect(status).toBe(200);
			expect(body).toEqual({ allowed: true, remaining: 2, limit: 3 });
		});
	});

	// -----------------------------------------------------------------------
	// consumeBudget
	// -----------------------------------------------------------------------

	describe("consumeBudget", () => {
		it("increments usage correctly", async () => {
			const stub = getStub("budget-consume-inc");

			const first = await rpc(stub, "consumeBudget", {
				sessionId: "sess-inc",
				toolName: "create_jira_issue",
				budgetLimit: 5,
			});
			expect(first.status).toBe(200);
			expect(first.body).toEqual({ used: 1, remaining: 4 });

			const second = await rpc(stub, "consumeBudget", {
				sessionId: "sess-inc",
				toolName: "create_jira_issue",
				budgetLimit: 5,
			});
			expect(second.status).toBe(200);
			expect(second.body).toEqual({ used: 2, remaining: 3 });
		});

		it("returns unlimited marker for zero budget", async () => {
			const stub = getStub("budget-consume-unlimited");
			const { status, body } = await rpc(stub, "consumeBudget", {
				sessionId: "sess-unlim",
				toolName: "brave_search",
				budgetLimit: 0,
			});

			expect(status).toBe(200);
			expect(body).toEqual({ used: 0, remaining: -1 });
		});

		it("multiple tools have independent budgets", async () => {
			const stub = getStub("budget-consume-independent");

			// Consume for tool A
			await rpc(stub, "consumeBudget", {
				sessionId: "sess-indep",
				toolName: "create_jira_issue",
				budgetLimit: 5,
			});
			await rpc(stub, "consumeBudget", {
				sessionId: "sess-indep",
				toolName: "create_jira_issue",
				budgetLimit: 5,
			});

			// Consume for tool B
			await rpc(stub, "consumeBudget", {
				sessionId: "sess-indep",
				toolName: "send_email",
				budgetLimit: 3,
			});

			// Check tool A: used 2
			const checkA = await rpc(stub, "checkBudget", {
				sessionId: "sess-indep",
				toolName: "create_jira_issue",
				budgetLimit: 5,
			});
			expect(checkA.body).toEqual({ allowed: true, remaining: 3, limit: 5 });

			// Check tool B: used 1
			const checkB = await rpc(stub, "checkBudget", {
				sessionId: "sess-indep",
				toolName: "send_email",
				budgetLimit: 3,
			});
			expect(checkB.body).toEqual({ allowed: true, remaining: 2, limit: 3 });
		});

		it("different sessions have independent budgets", async () => {
			const stub = getStub("budget-consume-sessions");

			// Consume for session A
			await rpc(stub, "consumeBudget", {
				sessionId: "sess-A",
				toolName: "git_push",
				budgetLimit: 2,
			});
			await rpc(stub, "consumeBudget", {
				sessionId: "sess-A",
				toolName: "git_push",
				budgetLimit: 2,
			});

			// Session A exhausted
			const checkA = await rpc(stub, "checkBudget", {
				sessionId: "sess-A",
				toolName: "git_push",
				budgetLimit: 2,
			});
			expect(checkA.body).toEqual({ allowed: false, remaining: 0, limit: 2 });

			// Session B starts fresh
			const checkB = await rpc(stub, "checkBudget", {
				sessionId: "sess-B",
				toolName: "git_push",
				budgetLimit: 2,
			});
			expect(checkB.body).toEqual({ allowed: true, remaining: 2, limit: 2 });
		});
	});

	// -----------------------------------------------------------------------
	// New session starts with zero usage
	// -----------------------------------------------------------------------

	describe("zero-baseline", () => {
		it("new session starts with zero usage for all budget tools", async () => {
			const stub = getStub("budget-zero-baseline");
			for (const [toolName, limit] of Object.entries(DEFAULT_TOOL_BUDGETS)) {
				const { body } = await rpc(stub, "checkBudget", {
					sessionId: "sess-zero",
					toolName,
					budgetLimit: limit,
				});
				expect(body, `${toolName} should have full budget`).toEqual({
					allowed: true,
					remaining: limit,
					limit,
				});
			}
		});
	});
});
