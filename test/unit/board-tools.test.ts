import { describe, expect, it, vi } from "vitest";
import {
	CompleteBoardTaskSchema,
	CreateBoardTaskSchema,
	ListBoardTasksSchema,
	MoveBoardTaskSchema,
	UpdateBoardTaskSchema,
	completeBoardTaskTool,
	createBoardTaskTool,
	listBoardTasksTool,
	moveBoardTaskTool,
	updateBoardTaskTool,
} from "../../src/tools/board";
import { DEFAULT_TOOL_POLICY } from "../../src/security/tool-policy";
import { registerAllTools } from "../../src/tools/register-all";
import { TOOL_REGISTRY } from "../../src/tools/registry";

// ---------------------------------------------------------------------------
// D1 mock helpers
// ---------------------------------------------------------------------------

function makeDb(options?: {
	allResults?: unknown[];
	firstResult?: unknown | null;
	runSuccess?: boolean;
}) {
	const allResults = options?.allResults ?? [];
	const firstResult = options?.firstResult ?? null;
	const runSuccess = options?.runSuccess ?? true;

	return {
		prepare: (_sql: string) => ({
			bind: (..._args: unknown[]) => ({
				all: async () => ({ results: allResults }),
				first: async () => firstResult,
				run: async () => ({ success: runSuccess }),
			}),
			all: async () => ({ results: allResults }),
			run: async () => ({ success: runSuccess }),
		}),
	};
}

function makeEnv(dbOverrides?: Parameters<typeof makeDb>[0]) {
	return {
		DB: makeDb(dbOverrides),
		WORKER_URL: "https://moltworker.test",
	};
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("Board MCP Tools", () => {
	describe("list_board_tasks", () => {
		it("returns formatted text listing", async () => {
			const env = makeEnv({
				allResults: [
					{
						id: "task-1",
						title: "Fix bug",
						body: null,
						column: "high",
						tags: null,
						position: 1,
						created_at: "2026-01-01T00:00:00Z",
						updated_at: "2026-01-01T00:00:00Z",
					},
					{
						id: "task-2",
						title: "Add feature",
						body: null,
						column: "medium",
						tags: '["frontend"]',
						position: 1,
						created_at: "2026-01-01T00:00:00Z",
						updated_at: "2026-01-01T00:00:00Z",
					},
				],
			});

			const result = await listBoardTasksTool.handler({}, env);
			expect(result.content).toContain("HIGH");
			expect(result.content).toContain("task-1: Fix bug");
			expect(result.content).toContain("MEDIUM");
			expect(result.content).toContain("task-2: Add feature [frontend]");
		});

		it("returns empty message when no tasks", async () => {
			const env = makeEnv({ allResults: [] });
			const result = await listBoardTasksTool.handler({}, env);
			expect(result.content).toBe("No tasks found.");
		});

		it("filters by column", async () => {
			const env = makeEnv({
				allResults: [
					{
						id: "task-1",
						title: "Critical task",
						body: null,
						column: "critical",
						tags: null,
						position: 1,
						created_at: "2026-01-01T00:00:00Z",
						updated_at: "2026-01-01T00:00:00Z",
					},
				],
			});

			const result = await listBoardTasksTool.handler({ column: "critical" }, env);
			expect(result.content).toContain("CRITICAL");
			expect(result.content).toContain("task-1: Critical task");
		});

		it("shows scoped message when filtering empty column", async () => {
			const env = makeEnv({ allResults: [] });
			const result = await listBoardTasksTool.handler({ column: "done" }, env);
			expect(result.content).toBe('No tasks found in column "done".');
		});
	});

	describe("create_board_task", () => {
		it("returns content and receipt", async () => {
			const env = makeEnv();
			const result = await createBoardTaskTool.handler({ title: "New task", column: "high" }, env);

			expect(result.content).toBeDefined();
			const parsed = JSON.parse(result.content);
			expect(parsed.title).toBe("New task");
			expect(parsed.column).toBe("high");
			expect(parsed.id).toMatch(/^task-/);

			expect(result.receipt).toBeDefined();
			expect(result.receipt.action).toBe("create_board_task");
			expect(result.receipt.verified).toBe(true);
			expect(result.receipt.resourceId).toMatch(/^task-/);
			expect(result.receipt.resourceUrl).toBe("https://moltworker.test/board");
		});

		it("accepts optional body and tags", async () => {
			const env = makeEnv();
			const result = await createBoardTaskTool.handler(
				{
					title: "Task with extras",
					column: "medium",
					body: "Some description",
					tags: ["tag1", "tag2"],
				},
				env,
			);

			const parsed = JSON.parse(result.content);
			expect(parsed.title).toBe("Task with extras");
			expect(result.receipt.verified).toBe(true);
		});

		it("validates column enum", () => {
			const result = CreateBoardTaskSchema.safeParse({
				title: "Test",
				column: "invalid-column",
			});
			expect(result.success).toBe(false);
		});

		it("rejects empty title", () => {
			const result = CreateBoardTaskSchema.safeParse({
				title: "",
				column: "high",
			});
			expect(result.success).toBe(false);
		});
	});

	describe("update_board_task", () => {
		it("updates fields and returns receipt", async () => {
			const env = makeEnv({
				firstResult: {
					id: "task-123",
					title: "Old title",
					body: null,
					column: "high",
					tags: null,
					position: 1,
					created_at: "2026-01-01T00:00:00Z",
					updated_at: "2026-01-01T00:00:00Z",
				},
			});

			const result = await updateBoardTaskTool.handler(
				{ taskId: "task-123", title: "New title", tags: ["urgent"] },
				env,
			);

			const parsed = JSON.parse(result.content);
			expect(parsed.taskId).toBe("task-123");
			expect(parsed.updated).toBe(true);

			expect(result.receipt).toBeDefined();
			expect(result.receipt.action).toBe("update_board_task");
			expect(result.receipt.verified).toBe(true);
			expect(result.receipt.verificationNote).toContain("title");
			expect(result.receipt.verificationNote).toContain("tags");
		});

		it("throws when task not found", async () => {
			const env = makeEnv({ firstResult: null });
			await expect(updateBoardTaskTool.handler({ taskId: "nonexistent" }, env)).rejects.toThrow(
				'Task "nonexistent" not found',
			);
		});

		it("handles no fields to update", async () => {
			const env = makeEnv({
				firstResult: {
					id: "task-123",
					title: "Title",
					body: null,
					column: "high",
					tags: null,
					position: 1,
					created_at: "2026-01-01T00:00:00Z",
					updated_at: "2026-01-01T00:00:00Z",
				},
			});

			const result = await updateBoardTaskTool.handler({ taskId: "task-123" }, env);
			expect(result.content).toBe("No fields to update.");
			expect(result.receipt.verificationNote).toBe("No changes applied");
		});
	});

	describe("move_board_task", () => {
		it("moves task to different column", async () => {
			const env = makeEnv({
				firstResult: {
					id: "task-456",
					title: "Task",
					body: null,
					column: "low",
					tags: null,
					position: 1,
					created_at: "2026-01-01T00:00:00Z",
					updated_at: "2026-01-01T00:00:00Z",
				},
			});

			const result = await moveBoardTaskTool.handler({ taskId: "task-456", column: "high" }, env);

			const parsed = JSON.parse(result.content);
			expect(parsed.taskId).toBe("task-456");
			expect(parsed.from).toBe("low");
			expect(parsed.to).toBe("high");
		});

		it("throws when task not found", async () => {
			const env = makeEnv({ firstResult: null });
			await expect(
				moveBoardTaskTool.handler({ taskId: "nope", column: "high" }, env),
			).rejects.toThrow('Task "nope" not found');
		});
	});

	describe("complete_board_task", () => {
		it("moves task to done column", async () => {
			const env = makeEnv({
				firstResult: {
					id: "task-789",
					title: "Finish it",
					body: null,
					column: "medium",
					tags: null,
					position: 1,
					created_at: "2026-01-01T00:00:00Z",
					updated_at: "2026-01-01T00:00:00Z",
				},
			});

			const result = await completeBoardTaskTool.handler({ taskId: "task-789" }, env);

			const parsed = JSON.parse(result.content);
			expect(parsed.taskId).toBe("task-789");
			expect(parsed.from).toBe("medium");
			expect(parsed.to).toBe("done");
		});

		it("throws when task not found", async () => {
			const env = makeEnv({ firstResult: null });
			await expect(
				completeBoardTaskTool.handler({ taskId: "gone", column: "done" }, env),
			).rejects.toThrow('Task "gone" not found');
		});
	});

	describe("tool metadata", () => {
		it("all board tools have service field 'board' in registry", () => {
			registerAllTools();
			const boardTools = [
				"list_board_tasks",
				"create_board_task",
				"update_board_task",
				"move_board_task",
				"complete_board_task",
			];
			for (const name of boardTools) {
				const tool = TOOL_REGISTRY.get(name);
				expect(tool, `Tool "${name}" not in registry`).toBeDefined();
				expect(tool!.service).toBe("board");
			}
		});

		it("HITL flags are correct", () => {
			expect(listBoardTasksTool.requiresHitl).toBe(false);
			expect(createBoardTaskTool.requiresHitl).toBe(true);
			expect(updateBoardTaskTool.requiresHitl).toBe(true);
			expect(moveBoardTaskTool.requiresHitl).toBe(false);
			expect(completeBoardTaskTool.requiresHitl).toBe(false);
		});
	});

	describe("schema validation", () => {
		it("taskId rejects path traversal", () => {
			const result = MoveBoardTaskSchema.safeParse({
				taskId: "../etc/passwd",
				column: "high",
			});
			expect(result.success).toBe(false);
		});

		it("taskId accepts valid IDs", () => {
			const result = MoveBoardTaskSchema.safeParse({
				taskId: "task-abc_123",
				column: "high",
			});
			expect(result.success).toBe(true);
		});

		it("tags limited to 20 items", () => {
			const result = CreateBoardTaskSchema.safeParse({
				title: "Test",
				column: "high",
				tags: Array.from({ length: 21 }, (_, i) => `tag${i}`),
			});
			expect(result.success).toBe(false);
		});

		it("title limited to 1000 chars", () => {
			const result = CreateBoardTaskSchema.safeParse({
				title: "x".repeat(1001),
				column: "high",
			});
			expect(result.success).toBe(false);
		});

		it("body limited to 10000 chars", () => {
			const result = CreateBoardTaskSchema.safeParse({
				title: "Test",
				column: "high",
				body: "x".repeat(10001),
			});
			expect(result.success).toBe(false);
		});
	});

	describe("tool-policy alignment", () => {
		it("requiresHitl matches DEFAULT_TOOL_POLICY approvalMode for all board tools", () => {
			const boardTools = [
				listBoardTasksTool,
				createBoardTaskTool,
				updateBoardTaskTool,
				moveBoardTaskTool,
				completeBoardTaskTool,
			];

			for (const tool of boardTools) {
				const policy = DEFAULT_TOOL_POLICY[tool.name];
				expect(policy, `Missing policy entry for "${tool.name}"`).toBeDefined();

				if (tool.requiresHitl) {
					expect(
						policy!.approvalMode,
						`${tool.name}: requiresHitl=true but policy is not 'ask'`,
					).toBe("ask");
				} else {
					expect(
						policy!.approvalMode,
						`${tool.name}: requiresHitl=false but policy is not 'allow'`,
					).toBe("allow");
				}
			}
		});
	});
});
