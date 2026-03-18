import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";
import { listTasksTool } from "../../src/tools/list-tasks";
import { createTaskTool } from "../../src/tools/create-task";
import { updateTaskTool } from "../../src/tools/update-task";
import { deleteTaskTool } from "../../src/tools/delete-task";

describe("Task MCP Tools", () => {
	describe("list_tasks", () => {
		it("does not require HITL confirmation", () => {
			expect(listTasksTool.requiresHitl).toBe(false);
		});

		it("returns tasks for given section", async () => {
			await createTaskTool.handler({ text: "Test task", section: "active" }, env);
			const result = await listTasksTool.handler({ section: "active" }, env);
			const parsed = JSON.parse(result.content);
			expect(parsed.tasks.length).toBeGreaterThanOrEqual(1);
		});

		it("returns all tasks when no section provided", async () => {
			const result = await listTasksTool.handler({}, env);
			const parsed = JSON.parse(result.content);
			expect(Array.isArray(parsed.tasks)).toBe(true);
		});
	});

	describe("create_task", () => {
		it("requires HITL confirmation", () => {
			expect(createTaskTool.requiresHitl).toBe(true);
		});

		it("validates input with Zod — rejects empty text", async () => {
			await expect(createTaskTool.handler({ text: "" }, env)).rejects.toThrow();
		});

		it("rejects invalid section", async () => {
			await expect(
				createTaskTool.handler({ text: "X", section: "invalid" }, env),
			).rejects.toThrow();
		});

		it("creates task and returns it in content", async () => {
			const result = await createTaskTool.handler(
				{ text: "New task", section: "active", priority: 3 },
				env,
			);
			const parsed = JSON.parse(result.content);
			expect(parsed.task.text).toBe("New task");
			expect(parsed.task.section).toBe("active");
			expect(parsed.task.priority).toBe(3);
			expect(parsed.task.id).toHaveLength(32);
		});
	});

	describe("update_task", () => {
		it("requires HITL confirmation", () => {
			expect(updateTaskTool.requiresHitl).toBe(true);
		});

		it("rejects id shorter than 32 chars", async () => {
			await expect(
				updateTaskTool.handler({ id: "short", text: "nope" }, env),
			).rejects.toThrow();
		});

		it("updates task text", async () => {
			const created = await createTaskTool.handler({ text: "Original", section: "active" }, env);
			const task = JSON.parse(created.content).task;
			const result = await updateTaskTool.handler({ id: task.id, text: "Updated" }, env);
			const parsed = JSON.parse(result.content);
			expect(parsed.task.text).toBe("Updated");
		});
	});

	describe("delete_task", () => {
		it("requires HITL confirmation", () => {
			expect(deleteTaskTool.requiresHitl).toBe(true);
		});

		it("rejects invalid id format", async () => {
			await expect(deleteTaskTool.handler({ id: "short" }, env)).rejects.toThrow();
		});

		it("deletes task and returns confirmation", async () => {
			const created = await createTaskTool.handler(
				{ text: "To be deleted", section: "someday" },
				env,
			);
			const task = JSON.parse(created.content).task;
			const result = await deleteTaskTool.handler({ id: task.id }, env);
			const parsed = JSON.parse(result.content);
			expect(parsed.deleted).toBe(true);
			expect(parsed.id).toBe(task.id);
		});

		it("throws when deleting non-existent task", async () => {
			await expect(deleteTaskTool.handler({ id: "c".repeat(32) }, env)).rejects.toThrow(
				"Task not found",
			);
		});
	});
});
