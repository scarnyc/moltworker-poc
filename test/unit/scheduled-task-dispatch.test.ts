import { afterEach, describe, expect, it, vi } from "vitest";
import {
	queryDueTasks,
	executeScheduledTask,
	type ScheduledTaskRow,
} from "../../src/handlers/scheduled";

function makeDb(rows: ScheduledTaskRow[] = []) {
	const allMock = vi.fn().mockResolvedValue({ results: rows });
	const runMock = vi.fn().mockResolvedValue({ success: true });
	return {
		prepare: vi.fn().mockReturnValue({
			bind: vi.fn().mockReturnValue({
				all: allMock,
				run: runMock,
				first: vi.fn().mockResolvedValue(null),
			}),
			first: vi.fn().mockResolvedValue({ prev_hash: null }),
			run: runMock,
		}),
		batch: vi.fn().mockResolvedValue([{ success: true }]),
		_allMock: allMock,
		_runMock: runMock,
	};
}

describe("queryDueTasks", () => {
	it("returns tasks with status approved and trigger_at <= now", async () => {
		const pastTime = new Date(Date.now() - 60_000).toISOString();
		const rows: ScheduledTaskRow[] = [
			{
				id: "sched-1",
				summary: "Check PR",
				trigger_at: pastTime,
				recurrence: null,
				skill: null,
				tools: null,
				status: "approved",
				created_by_session: "sess-1",
				created_at: pastTime,
			},
		];
		const db = makeDb(rows);
		const result = await queryDueTasks(db as unknown as D1Database);
		expect(result).toHaveLength(1);
		expect(result[0].id).toBe("sched-1");
	});

	it("returns empty array when no tasks are due", async () => {
		const db = makeDb([]);
		const result = await queryDueTasks(db as unknown as D1Database);
		expect(result).toHaveLength(0);
	});
});

describe("executeScheduledTask", () => {
	afterEach(() => vi.restoreAllMocks());

	it("marks task as executed after dispatch", async () => {
		const db = makeDb();
		const task: ScheduledTaskRow = {
			id: "sched-1",
			summary: "Check PR",
			trigger_at: new Date().toISOString(),
			recurrence: null,
			skill: null,
			tools: null,
			status: "approved",
			created_by_session: "sess-1",
			created_at: new Date().toISOString(),
		};

		// Mock the container spawn to be a no-op for unit test
		const mockSpawn = vi.fn().mockResolvedValue(undefined);
		await executeScheduledTask(task, db as unknown as D1Database, mockSpawn);

		expect(db._runMock).toHaveBeenCalled();
		expect(mockSpawn).toHaveBeenCalledWith(expect.objectContaining({ summary: "Check PR" }));
	});

	it("creates next instance for recurring tasks", async () => {
		const db = makeDb();
		const task: ScheduledTaskRow = {
			id: "sched-1",
			summary: "Daily inbox check",
			trigger_at: new Date().toISOString(),
			recurrence: "daily",
			skill: null,
			tools: null,
			status: "approved",
			created_by_session: "sess-1",
			created_at: new Date().toISOString(),
		};

		const mockSpawn = vi.fn().mockResolvedValue(undefined);
		await executeScheduledTask(task, db as unknown as D1Database, mockSpawn);

		// Should have INSERT for the next recurrence instance
		const insertCalls = db.prepare.mock.calls.filter(
			(call: string[]) =>
				typeof call[0] === "string" && call[0].includes("INSERT INTO scheduled_tasks"),
		);
		expect(insertCalls.length).toBeGreaterThanOrEqual(1);
	});

	it("does not create next instance for once recurrence", async () => {
		const db = makeDb();
		const task: ScheduledTaskRow = {
			id: "sched-1",
			summary: "One-time check",
			trigger_at: new Date().toISOString(),
			recurrence: "once",
			skill: null,
			tools: null,
			status: "approved",
			created_by_session: "sess-1",
			created_at: new Date().toISOString(),
		};

		const mockSpawn = vi.fn().mockResolvedValue(undefined);
		await executeScheduledTask(task, db as unknown as D1Database, mockSpawn);

		const insertCalls = db.prepare.mock.calls.filter(
			(call: string[]) =>
				typeof call[0] === "string" && call[0].includes("INSERT INTO scheduled_tasks"),
		);
		expect(insertCalls).toHaveLength(0);
	});

	it("does not create next instance for null recurrence", async () => {
		const db = makeDb();
		const task: ScheduledTaskRow = {
			id: "sched-1",
			summary: "No recurrence",
			trigger_at: new Date().toISOString(),
			recurrence: null,
			skill: null,
			tools: null,
			status: "approved",
			created_by_session: "sess-1",
			created_at: new Date().toISOString(),
		};

		const mockSpawn = vi.fn().mockResolvedValue(undefined);
		await executeScheduledTask(task, db as unknown as D1Database, mockSpawn);

		const insertCalls = db.prepare.mock.calls.filter(
			(call: string[]) =>
				typeof call[0] === "string" && call[0].includes("INSERT INTO scheduled_tasks"),
		);
		expect(insertCalls).toHaveLength(0);
	});

	it("passes parsed tools array to spawn", async () => {
		const db = makeDb();
		const task: ScheduledTaskRow = {
			id: "sched-1",
			summary: "Search task",
			trigger_at: new Date().toISOString(),
			recurrence: null,
			skill: null,
			tools: JSON.stringify(["brave_search", "browser_navigate"]),
			status: "approved",
			created_by_session: "sess-1",
			created_at: new Date().toISOString(),
		};

		const mockSpawn = vi.fn().mockResolvedValue(undefined);
		await executeScheduledTask(task, db as unknown as D1Database, mockSpawn);

		expect(mockSpawn).toHaveBeenCalledWith(
			expect.objectContaining({
				tools: ["brave_search", "browser_navigate"],
			}),
		);
	});
});
