import { afterEach, describe, expect, it, vi } from "vitest";
import {
	queryDueTasks,
	executeScheduledTask,
	nextTriggerAt,
	reconcilePendingTasks,
	type ScheduledTaskRow,
} from "../../src/handlers/scheduled";

function makeDb(rows: ScheduledTaskRow[] = []) {
	const allMock = vi.fn().mockResolvedValue({ results: rows });
	const runMock = vi.fn().mockResolvedValue({ success: true });
	return {
		prepare: vi.fn().mockImplementation(() => ({
			bind: vi.fn().mockReturnValue({
				all: allMock,
				run: runMock,
				first: vi.fn().mockResolvedValue(null),
			}),
			first: vi.fn().mockResolvedValue({ prev_hash: null }),
			run: runMock,
		})),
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
		const nextId = await executeScheduledTask(task, db as unknown as D1Database, mockSpawn);

		expect(db._runMock).toHaveBeenCalled();
		expect(mockSpawn).toHaveBeenCalledWith(expect.objectContaining({ summary: "Check PR" }));
		expect(nextId).toBeNull();
	});

	it("creates next instance for recurring tasks and returns next ID", async () => {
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
		const nextId = await executeScheduledTask(task, db as unknown as D1Database, mockSpawn);

		// Should have INSERT for the next recurrence instance
		const insertCalls = db.prepare.mock.calls.filter(
			(call: string[]) =>
				typeof call[0] === "string" && call[0].includes("INSERT INTO scheduled_tasks"),
		);
		expect(insertCalls.length).toBeGreaterThanOrEqual(1);
		expect(nextId).toMatch(/^sched-/);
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

	it("does NOT mark task as executed when spawn rejects", async () => {
		const db = makeDb();
		const task: ScheduledTaskRow = {
			id: "sched-fail",
			summary: "Failing task",
			trigger_at: new Date().toISOString(),
			recurrence: null,
			skill: null,
			tools: null,
			status: "approved",
			created_by_session: "sess-1",
			created_at: new Date().toISOString(),
		};

		const mockSpawn = vi.fn().mockRejectedValue(new Error("container spawn failed"));
		await expect(
			executeScheduledTask(task, db as unknown as D1Database, mockSpawn),
		).rejects.toThrow("container spawn failed");

		// UPDATE should not have been called because spawn threw before it
		expect(db._runMock).not.toHaveBeenCalled();
	});

	it("creates next instance with trigger_at 7 days later for weekly recurrence", async () => {
		const db = makeDb();
		const baseTrigger = "2026-04-01T12:00:00.000Z";
		const task: ScheduledTaskRow = {
			id: "sched-w",
			summary: "Weekly check",
			trigger_at: baseTrigger,
			recurrence: "weekly",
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
		expect(insertCalls).toHaveLength(1);

		// The bind call for INSERT should have the next trigger_at 7 days later
		// bind args: nextId, summary, nextTrigger, recurrence, skill, tools, session, now
		const bindCalls = db.prepare.mock.results
			.filter(
				(_: unknown, i: number) =>
					typeof db.prepare.mock.calls[i][0] === "string" &&
					(db.prepare.mock.calls[i][0] as string).includes("INSERT INTO scheduled_tasks"),
			)
			.map((r: { value: { bind: ReturnType<typeof vi.fn> } }) => r.value.bind.mock.calls[0]);

		expect(bindCalls).toHaveLength(1);
		const nextTrigger = bindCalls[0][2] as string;
		expect(nextTrigger).toBe("2026-04-08T12:00:00.000Z");
	});
});

describe("queryDueTasks — status filtering", () => {
	it("SQL query only selects approved tasks (not pending or executed)", () => {
		const db = makeDb([]);
		// queryDueTasks is called — we verify the SQL contains status = 'approved'
		queryDueTasks(db as unknown as D1Database);
		const sql = db.prepare.mock.calls[0][0] as string;
		expect(sql).toContain("status = 'approved'");
		expect(sql).not.toContain("'pending'");
		expect(sql).not.toContain("'executed'");
	});
});

describe("nextTriggerAt", () => {
	it("daily rollover at month boundary (Jan 31 → Feb 1)", () => {
		const result = nextTriggerAt("2026-01-31T12:00:00.000Z", "daily");
		// JS Date: Jan 31 + 1 day = Feb 1
		expect(result).toBe("2026-02-01T12:00:00.000Z");
	});

	it("weekly rollover adds 7 days", () => {
		const result = nextTriggerAt("2026-04-01T08:30:00.000Z", "weekly");
		expect(result).toBe("2026-04-08T08:30:00.000Z");
	});

	it("throws on unknown recurrence value", () => {
		expect(() => nextTriggerAt("2026-04-01T12:00:00.000Z", "monthly")).toThrow(
			"Unknown recurrence type: monthly",
		);
	});
});

describe("reconcilePendingTasks", () => {
	it("promotes pending task to approved when confirmation is approved", async () => {
		const runMock = vi.fn().mockResolvedValue({ success: true });
		const db = {
			prepare: vi.fn().mockImplementation((sql: string) => {
				if (sql.includes("SELECT id, confirmation_id")) {
					return {
						bind: vi.fn().mockReturnValue({
							all: vi.fn().mockResolvedValue({
								results: [{ id: "sched-1", confirmation_id: "conf-abc123" }],
							}),
						}),
					};
				}
				if (sql.includes("SELECT status FROM pending_confirmations")) {
					return {
						bind: vi.fn().mockReturnValue({
							first: vi.fn().mockResolvedValue({ status: "approved" }),
						}),
					};
				}
				// UPDATE scheduled_tasks
				return {
					bind: vi.fn().mockReturnValue({ run: runMock }),
				};
			}),
			batch: vi.fn().mockResolvedValue([{ success: true }]),
		};

		const promoted = await reconcilePendingTasks(db as unknown as D1Database);
		expect(promoted).toBe(1);
		expect(runMock).toHaveBeenCalled();
	});

	it("cancels pending task when confirmation is denied", async () => {
		const runMock = vi.fn().mockResolvedValue({ success: true });
		const db = {
			prepare: vi.fn().mockImplementation((sql: string) => {
				if (sql.includes("SELECT id, confirmation_id")) {
					return {
						bind: vi.fn().mockReturnValue({
							all: vi.fn().mockResolvedValue({
								results: [{ id: "sched-1", confirmation_id: "conf-abc123" }],
							}),
						}),
					};
				}
				if (sql.includes("SELECT status FROM pending_confirmations")) {
					return {
						bind: vi.fn().mockReturnValue({
							first: vi.fn().mockResolvedValue({ status: "denied" }),
						}),
					};
				}
				return {
					bind: vi.fn().mockReturnValue({ run: runMock }),
				};
			}),
			batch: vi.fn().mockResolvedValue([{ success: true }]),
		};

		const promoted = await reconcilePendingTasks(db as unknown as D1Database);
		expect(promoted).toBe(0);
		// Should have called UPDATE to cancel
		expect(runMock).toHaveBeenCalled();
	});

	it("returns 0 when no pending tasks with confirmation_id", async () => {
		const db = {
			prepare: vi.fn().mockReturnValue({
				bind: vi.fn().mockReturnValue({
					all: vi.fn().mockResolvedValue({ results: [] }),
				}),
			}),
			batch: vi.fn().mockResolvedValue([{ success: true }]),
		};

		const promoted = await reconcilePendingTasks(db as unknown as D1Database);
		expect(promoted).toBe(0);
	});

	it("leaves pending task as-is when confirmation is still pending", async () => {
		const runMock = vi.fn().mockResolvedValue({ success: true });
		const db = {
			prepare: vi.fn().mockImplementation((sql: string) => {
				if (sql.includes("SELECT id, confirmation_id")) {
					return {
						bind: vi.fn().mockReturnValue({
							all: vi.fn().mockResolvedValue({
								results: [{ id: "sched-1", confirmation_id: "conf-abc123" }],
							}),
						}),
					};
				}
				if (sql.includes("SELECT status FROM pending_confirmations")) {
					return {
						bind: vi.fn().mockReturnValue({
							first: vi.fn().mockResolvedValue({ status: "pending" }),
						}),
					};
				}
				return {
					bind: vi.fn().mockReturnValue({ run: runMock }),
				};
			}),
			batch: vi.fn().mockResolvedValue([{ success: true }]),
		};

		const promoted = await reconcilePendingTasks(db as unknown as D1Database);
		expect(promoted).toBe(0);
		// No UPDATE should have been called
		expect(runMock).not.toHaveBeenCalled();
	});
});
