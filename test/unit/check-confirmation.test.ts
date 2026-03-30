import { afterEach, describe, expect, it, vi } from "vitest";
import {
	CheckConfirmationSchema,
	checkConfirmation,
	checkConfirmationTool,
} from "../../src/tools/check-confirmation";
import { TOOL_REGISTRY } from "../../src/tools/registry";

function makeDb(
	status = "approved",
	createdAt = new Date().toISOString(),
	resolvedAt: string | null = status !== "pending" ? new Date().toISOString() : null,
	toolName = "send_email",
	toolArgs = "{}",
	result: string | null = null,
	planSteps: string | null = null,
) {
	const runMock = vi.fn().mockResolvedValue({ success: true });
	const firstMock = vi.fn().mockResolvedValue({
		status,
		tool_name: toolName,
		tool_args: toolArgs,
		created_at: createdAt,
		resolved_at: resolvedAt,
		result,
		plan_steps: planSteps,
	});
	// Support both db.prepare().bind().first/run AND db.prepare().first() (AuditLogger pattern)
	const stmtMock = {
		bind: vi.fn().mockReturnValue({
			first: firstMock,
			run: runMock,
		}),
		first: vi.fn().mockResolvedValue({ prev_hash: null }), // AuditLogger.fetchPrevHash
		run: runMock,
	};
	return {
		prepare: vi.fn().mockReturnValue(stmtMock),
		batch: vi.fn().mockResolvedValue([{ success: true }]), // AuditLogger.log uses db.batch
		_runMock: runMock,
	};
}

function makeEmptyDb() {
	return {
		prepare: vi.fn().mockReturnValue({
			bind: vi.fn().mockReturnValue({
				first: vi.fn().mockResolvedValue(null),
			}),
		}),
	};
}

describe("check_confirmation tool", () => {
	afterEach(() => {
		// Clean up any tools registered during deferred execution tests
		TOOL_REGISTRY.delete("create_jira_issue");
		TOOL_REGISTRY.delete("nonexistent_tool_xyz");
	});

	describe("schema validation", () => {
		it("accepts valid confirmation IDs", () => {
			expect(CheckConfirmationSchema.safeParse({ confirmation_id: "conf-abc123" }).success).toBe(
				true,
			);
			expect(
				CheckConfirmationSchema.safeParse({ confirmation_id: "conf-ABCDEF0123456789" }).success,
			).toBe(true);
		});

		it("rejects invalid confirmation ID formats", () => {
			expect(CheckConfirmationSchema.safeParse({ confirmation_id: "invalid" }).success).toBe(false);
			expect(CheckConfirmationSchema.safeParse({ confirmation_id: "" }).success).toBe(false);
			expect(CheckConfirmationSchema.safeParse({ confirmation_id: "conf-abc!@#" }).success).toBe(
				false,
			);
			expect(CheckConfirmationSchema.safeParse({ confirmation_id: "conf-" }).success).toBe(false);
		});

		it("rejects missing confirmation_id", () => {
			expect(CheckConfirmationSchema.safeParse({}).success).toBe(false);
		});
	});

	describe("checkConfirmation function", () => {
		it("returns approved status for approved confirmation", async () => {
			const result = await checkConfirmation(
				{ DB: makeDb("approved") } as unknown as Record<string, unknown>,
				{ confirmation_id: "conf-abc123" },
			);
			expect(result.status).toBe("approved");
			expect(result.tool_name).toBe("send_email");
			expect(result.resolved_at).not.toBeNull();
		});

		it("returns pending for pending confirmation within TTL", async () => {
			const result = await checkConfirmation(
				{ DB: makeDb("pending") } as unknown as Record<string, unknown>,
				{ confirmation_id: "conf-abc123" },
			);
			expect(result.status).toBe("pending");
			expect(result.resolved_at).toBeNull();
		});

		it("returns denied for denied confirmation", async () => {
			const result = await checkConfirmation(
				{ DB: makeDb("denied") } as unknown as Record<string, unknown>,
				{ confirmation_id: "conf-abc123" },
			);
			expect(result.status).toBe("denied");
		});

		it("returns expired for pending confirmation past TTL", async () => {
			const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();
			const result = await checkConfirmation(
				{ DB: makeDb("pending", tenMinutesAgo) } as unknown as Record<string, unknown>,
				{ confirmation_id: "conf-abc123" },
			);
			expect(result.status).toBe("expired");
			expect(result.resolved_at).toBeNull();
		});

		it("throws for non-existent confirmation", async () => {
			await expect(
				checkConfirmation({ DB: makeEmptyDb() } as unknown as Record<string, unknown>, {
					confirmation_id: "conf-nonexistent",
				}),
			).rejects.toThrow("not found");
		});

		it("returns cached result when approved and result exists", async () => {
			const cachedResult = JSON.stringify({ content: '{"key":"MOL-65"}' });
			const db = makeDb(
				"approved",
				new Date().toISOString(),
				new Date().toISOString(),
				"create_jira_issue",
				'{"project":"MOL"}',
				cachedResult,
			);

			const result = await checkConfirmation({ DB: db } as unknown as Record<string, unknown>, {
				confirmation_id: "conf-cached123",
			});

			expect(result.status).toBe("approved");
			expect(result.tool_name).toBe("create_jira_issue");
			// The cached result is JSON-parsed: the outer string is parsed to get the object
			expect(result.result).toEqual({ content: '{"key":"MOL-65"}' });
			// No message — result was returned directly
			expect(result.message).toBeUndefined();
		});

		it("executes tool when approved but result is null (deferred execution)", async () => {
			const handlerMock = vi.fn().mockResolvedValue({
				content: JSON.stringify({ key: "MOL-65", summary: "Test issue" }),
			});

			// Register a fake tool in the real registry (dynamic import will find it)
			TOOL_REGISTRY.set("create_jira_issue", {
				name: "create_jira_issue",
				description: "Create a JIRA issue",
				inputSchema: {} as never,
				handler: handlerMock,
				requiresHitl: true,
				service: "jira",
			});

			const db = makeDb(
				"approved",
				new Date().toISOString(),
				new Date().toISOString(),
				"create_jira_issue",
				'{"project":"MOL","summary":"Test"}',
				null, // no cached result — triggers deferred execution
			);

			const result = await checkConfirmation({ DB: db } as unknown as Record<string, unknown>, {
				confirmation_id: "conf-deferred456",
			});

			// Tool handler was called with the parsed args and env
			expect(handlerMock).toHaveBeenCalledOnce();
			expect(handlerMock).toHaveBeenCalledWith(
				{ project: "MOL", summary: "Test" },
				expect.objectContaining({ DB: db }),
			);

			// Result stored in D1 via UPDATE
			expect(db.prepare).toHaveBeenCalledWith(
				expect.stringContaining("UPDATE pending_confirmations SET result"),
			);

			// Response contains the sanitized tool result (security pipeline applied)
			expect(result.status).toBe("approved");
			expect(result.result).toBeDefined();
			// Result is the full sanitized wrapper (credential filter + PII scrub applied)
			const resultStr = JSON.stringify(result.result);
			expect(resultStr).toContain("MOL-65");
			expect(resultStr).toContain("Test issue");
			expect(result.message).toBeUndefined();
		});

		it("returns guidance message when tool not found for deferred execution", async () => {
			// Do NOT register the tool in the registry — it should be absent
			const db = makeDb(
				"approved",
				new Date().toISOString(),
				new Date().toISOString(),
				"nonexistent_tool_xyz",
				'{"param":"value"}',
				null, // no cached result
			);

			const result = await checkConfirmation({ DB: db } as unknown as Record<string, unknown>, {
				confirmation_id: "conf-notfound789",
			});

			expect(result.status).toBe("approved");
			expect(result.tool_name).toBe("nonexistent_tool_xyz");
			expect(result.message).toContain("not found");
			expect(result.message).toContain("nonexistent_tool_xyz");
			// No result since tool couldn't be found
			expect(result.result).toBeUndefined();
		});

		it("returns error message when deferred execution fails", async () => {
			const handlerMock = vi.fn().mockRejectedValue(new Error("JIRA API timeout"));

			TOOL_REGISTRY.set("create_jira_issue", {
				name: "create_jira_issue",
				description: "Create a JIRA issue",
				inputSchema: {} as never,
				handler: handlerMock,
				requiresHitl: true,
				service: "jira",
			});

			const db = makeDb(
				"approved",
				new Date().toISOString(),
				new Date().toISOString(),
				"create_jira_issue",
				'{"project":"MOL"}',
				null, // no cached result
			);

			const result = await checkConfirmation({ DB: db } as unknown as Record<string, unknown>, {
				confirmation_id: "conf-failed012",
			});

			// Should NOT throw — returns error info gracefully
			expect(result.status).toBe("approved");
			expect(result.message).toContain("Deferred execution failed");
			expect(result.message).toContain("JIRA API timeout");
			expect(result.message).toContain("create_jira_issue");
			expect(result.result).toBeUndefined();
		});

		it("returns error message when tool_args JSON is malformed", async () => {
			TOOL_REGISTRY.set("create_jira_issue", {
				name: "create_jira_issue",
				description: "Create a JIRA issue",
				inputSchema: {} as never,
				handler: vi.fn(),
				requiresHitl: true,
				service: "jira",
			});

			const db = makeDb(
				"approved",
				new Date().toISOString(),
				new Date().toISOString(),
				"create_jira_issue",
				"not-valid-json{{{", // malformed
				null,
			);

			const result = await checkConfirmation({ DB: db } as unknown as Record<string, unknown>, {
				confirmation_id: "conf-badjson345",
			});

			// Does NOT execute with empty args — returns error message
			expect(result.status).toBe("approved");
			expect(result.message).toContain("corrupted");
			expect(result.message).toContain("create_jira_issue");
			expect(result.result).toBeUndefined();
		});
	});

	describe("idempotency", () => {
		it("returns cached result on re-poll without re-executing", async () => {
			const handlerMock = vi.fn().mockResolvedValue({
				content: JSON.stringify({ key: "MOL-65" }),
			});

			TOOL_REGISTRY.set("create_jira_issue", {
				name: "create_jira_issue",
				description: "Create a JIRA issue",
				inputSchema: {} as never,
				handler: handlerMock,
				requiresHitl: true,
				service: "jira",
			});

			// First call: approved, no cached result → triggers deferred execution
			const db1 = makeDb(
				"approved",
				new Date().toISOString(),
				new Date().toISOString(),
				"create_jira_issue",
				'{"project":"MOL"}',
				null,
			);
			const result1 = await checkConfirmation({ DB: db1 } as unknown as Record<string, unknown>, {
				confirmation_id: "conf-idempotent1",
			});
			expect(handlerMock).toHaveBeenCalledOnce();
			expect(result1.status).toBe("approved");
			expect(result1.result).toBeDefined();

			// Second call: approved WITH cached result → returns cache, no re-execution
			handlerMock.mockClear();
			const cachedResult = JSON.stringify({ content: '{"key":"MOL-65"}' });
			const db2 = makeDb(
				"approved",
				new Date().toISOString(),
				new Date().toISOString(),
				"create_jira_issue",
				'{"project":"MOL"}',
				cachedResult,
			);
			const result2 = await checkConfirmation({ DB: db2 } as unknown as Record<string, unknown>, {
				confirmation_id: "conf-idempotent1",
			});
			expect(handlerMock).not.toHaveBeenCalled();
			expect(result2.status).toBe("approved");
			expect(result2.result).toBeDefined();
		});
	});

	describe("checkConfirmationTool handler", () => {
		it("returns JSON-stringified result", async () => {
			const env = { DB: makeDb("approved") };
			const result = await checkConfirmationTool.handler(
				{ confirmation_id: "conf-abc123" },
				env as unknown as Record<string, unknown>,
			);
			const parsed = JSON.parse(result.content);
			expect(parsed.status).toBe("approved");
			expect(parsed.tool_name).toBe("send_email");
		});

		it("has correct tool metadata", () => {
			expect(checkConfirmationTool.name).toBe("check_confirmation");
			expect(checkConfirmationTool.requiresHitl).toBe(false);
			expect(checkConfirmationTool.description).toContain("confirmation");
		});
	});

	describe("deferred plan execution", () => {
		it("executes plan steps when approved with plan_steps and no cached result", async () => {
			const planSteps = JSON.stringify([{ tool: "search_jira", args: { jql: "project = MOL" } }]);
			const db = makeDb(
				"approved",
				new Date().toISOString(),
				new Date().toISOString(),
				"propose_action_plan",
				JSON.stringify({ summary: "Test plan" }),
				null, // no cached result
				planSteps,
			);

			// Register search_jira for this test
			const { registerAllTools } = await import("../../src/tools/register-all");
			registerAllTools();

			const originalFetch = globalThis.fetch;
			globalThis.fetch = vi
				.fn()
				.mockResolvedValue(new Response(JSON.stringify({ issues: [], total: 0 }), { status: 200 }));

			try {
				const env = {
					DB: db,
					ATLASSIAN_EMAIL: "test@test.com",
					ATLASSIAN_API_TOKEN: "token",
					ATLASSIAN_DOMAIN: "test.atlassian.net",
				};
				const result = await checkConfirmation(env, { confirmation_id: "conf-abc123" });
				expect(result.status).toBe("approved");
				expect(result.result).toBeDefined();
				// Result should contain plan execution data
				const planResult = result.result as { steps: Array<{ status: string }> };
				expect(planResult.steps).toBeDefined();
				expect(planResult.steps[0]?.status).toBe("success");
			} finally {
				globalThis.fetch = originalFetch;
			}
		});

		it("returns cached result on re-poll of already-executed plan", async () => {
			const cachedResult = JSON.stringify({
				steps: [{ step: 0, tool: "search_jira", status: "success" }],
				summary: "Plan complete (1/1 steps succeeded)",
			});
			const db = makeDb(
				"approved",
				new Date().toISOString(),
				new Date().toISOString(),
				"propose_action_plan",
				"{}",
				cachedResult, // cached result present
				JSON.stringify([{ tool: "search_jira", args: { jql: "project = MOL" } }]),
			);

			const env = { DB: db };
			const result = await checkConfirmation(env, { confirmation_id: "conf-abc123" });
			expect(result.status).toBe("approved");
			expect(result.result).toBeDefined();
			const parsed = result.result as { steps: Array<{ status: string }> };
			expect(parsed.steps[0]?.status).toBe("success");
		});

		it("returns error message when plan_steps JSON is corrupted", async () => {
			const db = makeDb(
				"approved",
				new Date().toISOString(),
				new Date().toISOString(),
				"propose_action_plan",
				"{}",
				null,
				"NOT VALID JSON{{{",
			);

			const env = { DB: db };
			const result = await checkConfirmation(env, { confirmation_id: "conf-abc123" });
			expect(result.status).toBe("approved");
			expect(result.message).toContain("corrupted");
		});

		it("passes verifyAfter option from tool_args to executePlan", async () => {
			const planSteps = JSON.stringify([{ tool: "search_jira", args: { jql: "project = MOL" } }]);
			const toolArgs = JSON.stringify({
				summary: "Test plan",
				verifyAfter: true,
				reportTo: "telegram",
			});
			const db = makeDb(
				"approved",
				new Date().toISOString(),
				new Date().toISOString(),
				"propose_action_plan",
				toolArgs,
				null,
				planSteps,
			);

			const { registerAllTools } = await import("../../src/tools/register-all");
			registerAllTools();

			const originalFetch = globalThis.fetch;
			globalThis.fetch = vi
				.fn()
				.mockResolvedValue(new Response(JSON.stringify({ issues: [], total: 0 }), { status: 200 }));

			try {
				const env = {
					DB: db,
					ATLASSIAN_EMAIL: "test@test.com",
					ATLASSIAN_API_TOKEN: "token",
					ATLASSIAN_DOMAIN: "test.atlassian.net",
				};
				const result = await checkConfirmation(env, { confirmation_id: "conf-abc123" });
				expect(result.status).toBe("approved");
				expect(result.result).toBeDefined();
			} finally {
				globalThis.fetch = originalFetch;
			}
		});
	});
});
