import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import {
	type BoardApiDeps,
	type BoardTask,
	createTask,
	deleteTask,
	listTasks,
	moveTask,
	seedTasks,
	updateTask,
} from "../../src/handlers/board-api";
import type { Env } from "../../src/types";

// --- D1 Mock ---

interface MockStatement {
	_sql: string;
	_bindings: unknown[];
	all: () => Promise<{ results: unknown[] }>;
	first: <T = unknown>() => Promise<T | null>;
	run: () => Promise<{ success: boolean }>;
	bind: (...args: unknown[]) => MockStatement;
}

function makeDb(
	options: {
		allResults?: unknown[];
		firstResult?: unknown | null;
		batchResults?: { results: unknown[] }[];
	} = {},
) {
	const { allResults = [], firstResult = null, batchResults } = options;

	const db = {
		prepare: (_sql: string): MockStatement => {
			const stmt: MockStatement = {
				_sql,
				_bindings: [],
				all: async () => ({ results: allResults }),
				first: async () => firstResult as unknown as null,
				run: async () => ({ success: true }),
				bind: (...args: unknown[]) => {
					stmt._bindings = args;
					return stmt;
				},
			};
			return stmt;
		},
		batch: async (stmts: unknown[]) => {
			if (batchResults) return batchResults;
			return (stmts as unknown[]).map(() => ({ results: [] }));
		},
	};
	return db;
}

// --- Test App Factory ---

function createTestApp(deps: BoardApiDeps) {
	const app = new Hono<{ Bindings: Env }>();
	app.get("/board/api/tasks", (c) => listTasks(c, deps));
	app.post("/board/api/tasks", (c) => createTask(c, deps));
	app.post("/board/api/tasks/seed", (c) => seedTasks(c, deps));
	app.put("/board/api/tasks/:id", (c) => updateTask(c, deps));
	app.patch("/board/api/tasks/:id/move", (c) => moveTask(c, deps));
	app.delete("/board/api/tasks/:id", (c) => deleteTask(c, deps));
	return app;
}

const testEnv = {} as unknown as Env;

function makeDeps(db: ReturnType<typeof makeDb>, tasksMd: string | null = null): BoardApiDeps {
	return {
		getDb: () => db as unknown as D1Database,
		readTasksMd: async () => tasksMd,
	};
}

describe("Board API — listTasks", () => {
	it("returns tasks array", async () => {
		const tasks: BoardTask[] = [
			{
				id: "1",
				title: "T1",
				body: "",
				column: "critical",
				position: 1,
				created_at: "",
				updated_at: "",
				done_at: null,
				tags: "[]",
				source: null,
			},
		];
		const db = makeDb({ allResults: tasks });
		const app = createTestApp(makeDeps(db));

		const res = await app.request(
			new Request("http://localhost/board/api/tasks"),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { tasks: BoardTask[] };
		expect(body.tasks).toHaveLength(1);
		expect(body.tasks[0]!.title).toBe("T1");
	});

	it("filters by column when query param provided", async () => {
		const db = makeDb({ allResults: [] });
		const app = createTestApp(makeDeps(db));

		const res = await app.request(
			new Request("http://localhost/board/api/tasks?column=high"),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { tasks: unknown[] };
		expect(body.tasks).toEqual([]);
	});

	it("rejects invalid column filter", async () => {
		const db = makeDb();
		const app = createTestApp(makeDeps(db));

		const res = await app.request(
			new Request("http://localhost/board/api/tasks?column=invalid"),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(400);
	});
});

describe("Board API — createTask", () => {
	it("creates task with valid input and returns 201", async () => {
		const db = makeDb({ firstResult: { maxPos: 3 } });
		const app = createTestApp(makeDeps(db));

		const res = await app.request(
			new Request("http://localhost/board/api/tasks", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ title: "New task", column: "high" }),
			}),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(201);
		const body = (await res.json()) as { task: BoardTask };
		expect(body.task.title).toBe("New task");
		expect(body.task.column).toBe("high");
		expect(body.task.position).toBe(4);
	});

	it("returns 400 for invalid column", async () => {
		const db = makeDb();
		const app = createTestApp(makeDeps(db));

		const res = await app.request(
			new Request("http://localhost/board/api/tasks", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ title: "Bad", column: "invalid" }),
			}),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(400);
	});

	it("returns 400 for missing title", async () => {
		const db = makeDb();
		const app = createTestApp(makeDeps(db));

		const res = await app.request(
			new Request("http://localhost/board/api/tasks", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ column: "high" }),
			}),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(400);
	});

	it("defaults position to 1 when column is empty", async () => {
		const db = makeDb({ firstResult: { maxPos: null } });
		const app = createTestApp(makeDeps(db));

		const res = await app.request(
			new Request("http://localhost/board/api/tasks", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ title: "First", column: "low" }),
			}),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(201);
		const body = (await res.json()) as { task: BoardTask };
		expect(body.task.position).toBe(1);
	});
});

describe("Board API — updateTask", () => {
	it("updates task with valid input", async () => {
		const updatedTask = {
			id: "abc123",
			title: "Updated",
			body: "",
			column: "high",
			position: 1,
			created_at: "",
			updated_at: "",
			done_at: null,
			tags: "[]",
			source: null,
		};
		const db = makeDb({ firstResult: updatedTask });
		const app = createTestApp(makeDeps(db));

		const res = await app.request(
			new Request("http://localhost/board/api/tasks/abc123", {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ title: "Updated" }),
			}),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { task: BoardTask };
		expect(body.task.title).toBe("Updated");
	});

	it("returns 400 when no fields provided", async () => {
		const db = makeDb();
		const app = createTestApp(makeDeps(db));

		const res = await app.request(
			new Request("http://localhost/board/api/tasks/abc123", {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({}),
			}),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(400);
	});

	it("returns 400 for invalid ID format", async () => {
		const db = makeDb();
		const app = createTestApp(makeDeps(db));

		const res = await app.request(
			new Request("http://localhost/board/api/tasks/bad%20id!", {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ title: "hack" }),
			}),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(400);
	});

	it("returns 404 when task not found", async () => {
		const db = makeDb({ firstResult: null });
		const app = createTestApp(makeDeps(db));

		const res = await app.request(
			new Request("http://localhost/board/api/tasks/nonexistent", {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ title: "New title" }),
			}),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(404);
	});
});

describe("Board API — moveTask", () => {
	it("moves task to new column", async () => {
		const currentTask = {
			id: "task1",
			title: "T",
			body: "",
			column: "critical",
			position: 1,
			created_at: "",
			updated_at: "",
			done_at: null,
			tags: "[]",
			source: null,
		};
		const movedTask = { ...currentTask, column: "high", position: 1 };

		let callCount = 0;
		const db = makeDb();
		const origPrepare = db.prepare.bind(db);
		db.prepare = (sql: string) => {
			const stmt = origPrepare(sql);
			const origFirst = stmt.first.bind(stmt);
			const origBind = stmt.bind.bind(stmt);
			stmt.bind = (...args: unknown[]) => {
				const bound = origBind(...args);
				bound.first = async () => {
					callCount++;
					// 1st call: current task lookup
					if (callCount === 1) return currentTask as unknown as null;
					// 2nd call: MAX(position)
					if (callCount === 2) return { maxPos: 0 } as unknown as null;
					// 3rd call: updated task
					return movedTask as unknown as null;
				};
				return bound;
			};
			return stmt;
		};

		const app = createTestApp(makeDeps(db));

		const res = await app.request(
			new Request("http://localhost/board/api/tasks/task1/move", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ column: "high" }),
			}),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { task: BoardTask };
		expect(body.task.column).toBe("high");
	});

	it("sets done_at when moving to 'done'", async () => {
		const currentTask = {
			id: "task1",
			title: "T",
			body: "",
			column: "critical",
			position: 1,
			created_at: "",
			updated_at: "",
			done_at: null,
			tags: "[]",
			source: null,
		};
		const doneTask = { ...currentTask, column: "done", done_at: "2026-04-02 12:00:00" };

		let callCount = 0;
		const db = makeDb();
		const origPrepare = db.prepare.bind(db);
		db.prepare = (sql: string) => {
			const stmt = origPrepare(sql);
			const origBind = stmt.bind.bind(stmt);
			stmt.bind = (...args: unknown[]) => {
				const bound = origBind(...args);
				bound.first = async () => {
					callCount++;
					if (callCount === 1) return currentTask as unknown as null;
					if (callCount === 2) return { maxPos: 0 } as unknown as null;
					return doneTask as unknown as null;
				};
				return bound;
			};
			return stmt;
		};

		const app = createTestApp(makeDeps(db));

		const res = await app.request(
			new Request("http://localhost/board/api/tasks/task1/move", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ column: "done" }),
			}),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { task: BoardTask };
		expect(body.task.done_at).not.toBeNull();
	});

	it("returns 400 for invalid column in move", async () => {
		const db = makeDb();
		const app = createTestApp(makeDeps(db));

		const res = await app.request(
			new Request("http://localhost/board/api/tasks/task1/move", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ column: "invalid" }),
			}),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(400);
	});

	it("returns 400 for invalid ID format on move", async () => {
		const db = makeDb();
		const app = createTestApp(makeDeps(db));

		const res = await app.request(
			new Request("http://localhost/board/api/tasks/bad%20id!/move", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ column: "high" }),
			}),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(400);
	});

	it("moves task with afterId — midpoint between two tasks", async () => {
		const currentTask = {
			id: "task1",
			title: "T",
			body: "",
			column: "critical",
			position: 1,
			created_at: "",
			updated_at: "",
			done_at: null,
			tags: "[]",
			source: null,
		};
		const movedTask = { ...currentTask, column: "high", position: 3.0 };

		let callCount = 0;
		const db = makeDb();
		const origPrepare = db.prepare.bind(db);
		db.prepare = (sql: string) => {
			const stmt = origPrepare(sql);
			const origBind = stmt.bind.bind(stmt);
			stmt.bind = (...args: unknown[]) => {
				const bound = origBind(...args);
				bound.first = async () => {
					callCount++;
					// 1st call: current task lookup
					if (callCount === 1) return currentTask as unknown as null;
					// 2nd call: afterId task position
					if (callCount === 2) return { position: 2.0 } as unknown as null;
					// 3rd call: next task position
					if (callCount === 3) return { position: 4.0 } as unknown as null;
					// 4th call: updated task
					return movedTask as unknown as null;
				};
				return bound;
			};
			return stmt;
		};

		const app = createTestApp(makeDeps(db));

		const res = await app.request(
			new Request("http://localhost/board/api/tasks/task1/move", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ column: "high", afterId: "task-after" }),
			}),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { task: BoardTask };
		expect(body.task.position).toBe(3.0);
	});

	it("moves task with afterId — no next task (append)", async () => {
		const currentTask = {
			id: "task1",
			title: "T",
			body: "",
			column: "high",
			position: 1,
			created_at: "",
			updated_at: "",
			done_at: null,
			tags: "[]",
			source: null,
		};
		const movedTask = { ...currentTask, column: "high", position: 6.0 };

		let callCount = 0;
		const db = makeDb();
		const origPrepare = db.prepare.bind(db);
		db.prepare = (sql: string) => {
			const stmt = origPrepare(sql);
			const origBind = stmt.bind.bind(stmt);
			stmt.bind = (...args: unknown[]) => {
				const bound = origBind(...args);
				bound.first = async () => {
					callCount++;
					// 1st call: current task lookup
					if (callCount === 1) return currentTask as unknown as null;
					// 2nd call: afterId task position
					if (callCount === 2) return { position: 5.0 } as unknown as null;
					// 3rd call: no next task
					if (callCount === 3) return null;
					// 4th call: updated task
					return movedTask as unknown as null;
				};
				return bound;
			};
			return stmt;
		};

		const app = createTestApp(makeDeps(db));

		const res = await app.request(
			new Request("http://localhost/board/api/tasks/task1/move", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ column: "high", afterId: "task-after" }),
			}),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { task: BoardTask };
		expect(body.task.position).toBe(6.0);
	});

	it("moves task with afterId — afterId not found returns 404", async () => {
		const currentTask = {
			id: "task1",
			title: "T",
			body: "",
			column: "critical",
			position: 1,
			created_at: "",
			updated_at: "",
			done_at: null,
			tags: "[]",
			source: null,
		};

		let callCount = 0;
		const db = makeDb();
		const origPrepare = db.prepare.bind(db);
		db.prepare = (sql: string) => {
			const stmt = origPrepare(sql);
			const origBind = stmt.bind.bind(stmt);
			stmt.bind = (...args: unknown[]) => {
				const bound = origBind(...args);
				bound.first = async () => {
					callCount++;
					// 1st call: current task lookup — task exists
					if (callCount === 1) return currentTask as unknown as null;
					// 2nd call: afterId task — not found
					return null;
				};
				return bound;
			};
			return stmt;
		};

		const app = createTestApp(makeDeps(db));

		const res = await app.request(
			new Request("http://localhost/board/api/tasks/task1/move", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ column: "high", afterId: "nonexistent" }),
			}),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(404);
	});

	it("clears done_at when moving from done to another column", async () => {
		const currentTask = {
			id: "task1",
			title: "T",
			body: "",
			column: "done",
			position: 1,
			created_at: "",
			updated_at: "",
			done_at: "2026-01-01 00:00:00",
			tags: "[]",
			source: null,
		};
		const movedTask = { ...currentTask, column: "high", position: 1, done_at: null };

		let callCount = 0;
		const capturedBindArgs: unknown[][] = [];
		const db = makeDb();
		const origPrepare = db.prepare.bind(db);
		db.prepare = (sql: string) => {
			const stmt = origPrepare(sql);
			const origBind = stmt.bind.bind(stmt);
			stmt.bind = (...args: unknown[]) => {
				const bound = origBind(...args);
				capturedBindArgs.push(args);
				bound.first = async () => {
					callCount++;
					if (callCount === 1) return currentTask as unknown as null;
					if (callCount === 2) return { maxPos: 0 } as unknown as null;
					return movedTask as unknown as null;
				};
				return bound;
			};
			return stmt;
		};

		const app = createTestApp(makeDeps(db));

		const res = await app.request(
			new Request("http://localhost/board/api/tasks/task1/move", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ column: "high" }),
			}),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(200);
		// The UPDATE bind args are: [column, position, doneAt, id]
		// Find the UPDATE call — the one with 4+ args where first arg is the target column
		const updateArgs = capturedBindArgs.find((args) => args[0] === "high" && args.length >= 4);
		expect(updateArgs).toBeDefined();
		// done_at should be null (3rd positional arg in UPDATE bind)
		expect(updateArgs![2]).toBeNull();
	});

	function setupPositionMoveDb(opts: {
		currentTask: Record<string, unknown>;
		secondCallResult: Record<string, unknown> | null;
		movedTask: Record<string, unknown>;
	}) {
		let callCount = 0;
		const db = makeDb();
		const origPrepare = db.prepare.bind(db);
		db.prepare = (sql: string) => {
			const stmt = origPrepare(sql);
			const origBind = stmt.bind.bind(stmt);
			stmt.bind = (...args: unknown[]) => {
				const bound = origBind(...args);
				bound.first = async () => {
					callCount++;
					if (callCount === 1) return opts.currentTask as unknown as null;
					if (callCount === 2) return opts.secondCallResult as unknown as null;
					return opts.movedTask as unknown as null;
				};
				return bound;
			};
			return stmt;
		};
		return db;
	}

	it("moves task to top of column with position: top", async () => {
		const currentTask = {
			id: "task1",
			title: "T",
			body: "",
			column: "medium",
			position: 5,
			created_at: "",
			updated_at: "",
			done_at: null,
			tags: "[]",
			source: null,
		};
		const db = setupPositionMoveDb({
			currentTask,
			secondCallResult: { minPos: 3.0 },
			movedTask: { ...currentTask, column: "high", position: 2.0 },
		});
		const app = createTestApp(makeDeps(db));

		const res = await app.request(
			new Request("http://localhost/board/api/tasks/task1/move", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ column: "high", position: "top" }),
			}),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { task: BoardTask };
		expect(body.task.position).toBeLessThan(3);
	});

	it("moves task to top of empty column with position: top", async () => {
		const currentTask = {
			id: "task1",
			title: "T",
			body: "",
			column: "medium",
			position: 5,
			created_at: "",
			updated_at: "",
			done_at: null,
			tags: "[]",
			source: null,
		};
		const db = setupPositionMoveDb({
			currentTask,
			secondCallResult: { minPos: null },
			movedTask: { ...currentTask, column: "critical", position: 0 },
		});
		const app = createTestApp(makeDeps(db));

		const res = await app.request(
			new Request("http://localhost/board/api/tasks/task1/move", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ column: "critical", position: "top" }),
			}),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { task: BoardTask };
		expect(body.task.position).toBe(0);
	});

	it("moves task to bottom with position: bottom (same as default)", async () => {
		const currentTask = {
			id: "task1",
			title: "T",
			body: "",
			column: "medium",
			position: 1,
			created_at: "",
			updated_at: "",
			done_at: null,
			tags: "[]",
			source: null,
		};
		const db = setupPositionMoveDb({
			currentTask,
			secondCallResult: { maxPos: 5 },
			movedTask: { ...currentTask, column: "high", position: 6 },
		});
		const app = createTestApp(makeDeps(db));

		const res = await app.request(
			new Request("http://localhost/board/api/tasks/task1/move", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ column: "high", position: "bottom" }),
			}),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { task: BoardTask };
		expect(body.task.position).toBe(6);
	});

	it("rejects when both afterId and position are provided", async () => {
		const db = makeDb();
		const app = createTestApp(makeDeps(db));

		const res = await app.request(
			new Request("http://localhost/board/api/tasks/task1/move", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ column: "high", afterId: "task2", position: "top" }),
			}),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(400);
	});

	it("rejects invalid position value", async () => {
		const db = makeDb();
		const app = createTestApp(makeDeps(db));

		const res = await app.request(
			new Request("http://localhost/board/api/tasks/task1/move", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ column: "high", position: "middle" }),
			}),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(400);
	});

	it("moves task to top within same column (reorder)", async () => {
		const currentTask = {
			id: "task1",
			title: "T",
			body: "",
			column: "high",
			position: 5,
			created_at: "",
			updated_at: "",
			done_at: null,
			tags: "[]",
			source: null,
		};
		const movedTask = { ...currentTask, position: 0 };

		let callCount = 0;
		const db = makeDb();
		const origPrepare = db.prepare.bind(db);
		db.prepare = (sql: string) => {
			const stmt = origPrepare(sql);
			const origBind = stmt.bind.bind(stmt);
			stmt.bind = (...args: unknown[]) => {
				const bound = origBind(...args);
				bound.first = async () => {
					callCount++;
					// 1st call: current task lookup
					if (callCount === 1) return currentTask as unknown as null;
					// 2nd call: MIN(position) for same column
					if (callCount === 2) return { minPos: 1.0 } as unknown as null;
					// 3rd call: updated task
					return movedTask as unknown as null;
				};
				return bound;
			};
			return stmt;
		};

		const app = createTestApp(makeDeps(db));

		const res = await app.request(
			new Request("http://localhost/board/api/tasks/task1/move", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ column: "high", position: "top" }),
			}),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { task: BoardTask };
		// Same column reorder — done_at should remain null
		expect(body.task.done_at).toBeNull();
		expect(body.task.position).toBeLessThan(1);
	});
});

describe("Board API — deleteTask", () => {
	it("deletes task and returns { deleted: true }", async () => {
		const db = makeDb();
		const app = createTestApp(makeDeps(db));

		const res = await app.request(
			new Request("http://localhost/board/api/tasks/abc123", {
				method: "DELETE",
			}),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { deleted: boolean };
		expect(body.deleted).toBe(true);
	});

	it("returns 400 for invalid ID format on delete", async () => {
		const db = makeDb();
		const app = createTestApp(makeDeps(db));

		const res = await app.request(
			new Request("http://localhost/board/api/tasks/bad%20id!", {
				method: "DELETE",
			}),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(400);
	});
});

describe("Board API — seedTasks", () => {
	it("seeds when empty and inserts tasks", async () => {
		const markdown = `## Critical
- [ ] Task one
- [ ] Task two
## High
- [ ] Task three`;

		let firstCallCount = 0;
		const db = makeDb({ firstResult: { count: 0 } });
		const origPrepare = db.prepare.bind(db);
		db.prepare = (sql: string) => {
			const stmt = origPrepare(sql);
			const origBind = stmt.bind.bind(stmt);
			// Unbounded first (no bind) — used by initial COUNT check
			const origFirst = stmt.first;
			stmt.first = async () => {
				firstCallCount++;
				// 1st call: initial COUNT(*) — empty table
				if (firstCallCount === 1) return { count: 0 } as unknown as null;
				// 2nd call: post-insert COUNT(*) — 3 tasks inserted
				return { count: 3 } as unknown as null;
			};
			return stmt;
		};
		const app = createTestApp(makeDeps(db, markdown));

		const res = await app.request(
			new Request("http://localhost/board/api/tasks/seed", {
				method: "POST",
			}),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { seeded: number };
		expect(body.seeded).toBe(3);
	});

	it("returns { seeded: 0 } when tasks already exist", async () => {
		const db = makeDb({ firstResult: { count: 5 } });
		const app = createTestApp(makeDeps(db, "## Critical\n- [ ] Task"));

		const res = await app.request(
			new Request("http://localhost/board/api/tasks/seed", {
				method: "POST",
			}),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { seeded: number };
		expect(body.seeded).toBe(0);
	});

	it("returns 404 when TASKS.md not found", async () => {
		const db = makeDb({ firstResult: { count: 0 } });
		const app = createTestApp(makeDeps(db, null));

		const res = await app.request(
			new Request("http://localhost/board/api/tasks/seed", {
				method: "POST",
			}),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(404);
	});
});
