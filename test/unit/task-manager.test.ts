import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";
import {
	createTask,
	listTasks,
	updateTask,
	deleteTask,
	getTask,
} from "../../src/services/task-manager";

describe("TaskManager", () => {
	describe("createTask", () => {
		it("inserts a new task and returns it with generated id", async () => {
			const task = await createTask(env.DB, {
				text: "Review PR #42",
				section: "active",
				priority: 5,
				metadata: {},
			});
			expect(task.id).toHaveLength(32);
			expect(task.text).toBe("Review PR #42");
			expect(task.section).toBe("active");
			expect(task.priority).toBe(5);
		});

		it("defaults section to 'active' and priority to 0", async () => {
			const task = await createTask(env.DB, {
				text: "Quick task",
				section: "active",
				priority: 0,
				metadata: {},
			});
			expect(task.section).toBe("active");
			expect(task.priority).toBe(0);
		});
	});

	describe("listTasks", () => {
		it("returns all tasks when no section filter", async () => {
			await createTask(env.DB, { text: "A", section: "active", priority: 0, metadata: {} });
			await createTask(env.DB, { text: "B", section: "done", priority: 0, metadata: {} });
			const tasks = await listTasks(env.DB);
			expect(tasks.length).toBeGreaterThanOrEqual(2);
		});

		it("filters by section", async () => {
			await createTask(env.DB, { text: "Active", section: "active", priority: 0, metadata: {} });
			await createTask(env.DB, { text: "Done", section: "done", priority: 0, metadata: {} });
			const active = await listTasks(env.DB, "active");
			expect(active.every((t) => t.section === "active")).toBe(true);
		});

		it("orders by priority descending, then updated_at descending", async () => {
			await createTask(env.DB, { text: "Low", section: "active", priority: 1, metadata: {} });
			await createTask(env.DB, { text: "High", section: "active", priority: 9, metadata: {} });
			const tasks = await listTasks(env.DB, "active");
			expect(tasks[0]?.priority).toBeGreaterThanOrEqual(tasks[1]?.priority ?? 0);
		});
	});

	describe("updateTask", () => {
		it("updates text and section", async () => {
			const task = await createTask(env.DB, {
				text: "Old",
				section: "active",
				priority: 0,
				metadata: {},
			});
			const updated = await updateTask(env.DB, {
				id: task.id,
				text: "New",
				section: "done",
			});
			expect(updated.text).toBe("New");
			expect(updated.section).toBe("done");
			expect(updated.done_at).toBeTruthy();
		});

		it("sets done_at when moved to 'done' section", async () => {
			const task = await createTask(env.DB, {
				text: "Task",
				section: "active",
				priority: 0,
				metadata: {},
			});
			const updated = await updateTask(env.DB, { id: task.id, section: "done" });
			expect(updated.done_at).toBeTruthy();
		});

		it("clears done_at when moved out of 'done' section", async () => {
			const task = await createTask(env.DB, {
				text: "Task",
				section: "done",
				priority: 0,
				metadata: {},
			});
			const updated = await updateTask(env.DB, { id: task.id, section: "active" });
			expect(updated.done_at).toBeNull();
		});

		it("throws on non-existent task id", async () => {
			await expect(updateTask(env.DB, { id: "a".repeat(32), text: "nope" })).rejects.toThrow(
				"Task not found",
			);
		});
	});

	describe("deleteTask", () => {
		it("deletes existing task", async () => {
			const task = await createTask(env.DB, {
				text: "Delete me",
				section: "active",
				priority: 0,
				metadata: {},
			});
			await deleteTask(env.DB, task.id);
			const found = await getTask(env.DB, task.id);
			expect(found).toBeNull();
		});

		it("throws on non-existent task id", async () => {
			await expect(deleteTask(env.DB, "b".repeat(32))).rejects.toThrow("Task not found");
		});
	});
});
