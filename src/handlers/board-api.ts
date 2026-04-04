/**
 * Board API Handlers
 *
 * REST endpoints for the interactive Kanban board (MOL-8).
 * All handlers use DI for testability (vi.mock doesn't work in CF vitest pool).
 * Column is quoted in all SQL — it's a reserved keyword in SQLite.
 */

import type { Context } from "hono";
import { z } from "zod";
import { parseTasks } from "../board/seed-tasks";
import type { Env } from "../types";

// --- Schemas ---

const VALID_COLUMNS = ["critical", "high", "medium", "low", "someday", "done"] as const;
type ColumnName = (typeof VALID_COLUMNS)[number];

const ColumnSchema = z.enum(VALID_COLUMNS);

const IdParamSchema = z.string().regex(/^[a-zA-Z0-9_-]+$/);

const CreateTaskSchema = z.object({
	title: z.string().min(1).max(1000),
	column: ColumnSchema,
	body: z.string().max(10000).optional().default(""),
	tags: z.array(z.string().max(100)).max(20).optional().default([]),
});

const UpdateTaskSchema = z
	.object({
		title: z.string().min(1).max(1000).optional(),
		body: z.string().max(10000).optional(),
		tags: z.array(z.string().max(100)).max(20).optional(),
	})
	.refine((d) => d.title !== undefined || d.body !== undefined || d.tags !== undefined, {
		message: "At least one field (title, body, tags) is required",
	});

const MoveTaskSchema = z
	.object({
		column: ColumnSchema,
		afterId: z
			.string()
			.regex(/^[a-zA-Z0-9_-]+$/)
			.optional(),
		position: z.enum(["top", "bottom"]).optional(),
	})
	.refine((d) => !(d.afterId && d.position), {
		message: "afterId and position are mutually exclusive",
	});

export { CreateTaskSchema, UpdateTaskSchema, MoveTaskSchema, ColumnSchema, IdParamSchema };

// --- Types ---

export interface BoardTask {
	id: string;
	title: string;
	body: string;
	column: ColumnName;
	position: number;
	created_at: string;
	updated_at: string;
	done_at: string | null;
	tags: string;
	source: string | null;
}

// --- DI ---

export interface BoardApiDeps {
	getDb: (env: Env) => D1Database;
	readTasksMd: (env: Env) => Promise<string | null>;
}

const defaultDeps: BoardApiDeps = {
	getDb: (env) => env.DB,
	readTasksMd: async (env) => {
		const obj = await env.R2_WORKSPACE.get("workspace/TASKS.md");
		return obj ? await obj.text() : null;
	},
};

// --- Handlers ---

/**
 * GET /board/api/tasks — list all tasks, optional ?column= filter
 */
export async function listTasks(
	c: Context<{ Bindings: Env }>,
	deps: BoardApiDeps = defaultDeps,
): Promise<Response> {
	const db = deps.getDb(c.env);
	const columnFilter = c.req.query("column");

	if (columnFilter) {
		const parsed = ColumnSchema.safeParse(columnFilter);
		if (!parsed.success) {
			return c.json({ error: "Invalid column value" }, 400);
		}
		const result = await db
			.prepare('SELECT * FROM board_tasks WHERE "column" = ? ORDER BY position')
			.bind(parsed.data)
			.all();
		return c.json({ tasks: result.results });
	}

	const result = await db.prepare('SELECT * FROM board_tasks ORDER BY "column", position').all();
	return c.json({ tasks: result.results });
}

/**
 * POST /board/api/tasks — create a task
 */
export async function createTask(
	c: Context<{ Bindings: Env }>,
	deps: BoardApiDeps = defaultDeps,
): Promise<Response> {
	const body = await c.req.json().catch(() => null);
	const parsed = CreateTaskSchema.safeParse(body);
	if (!parsed.success) {
		return c.json({ error: "Invalid request body", details: parsed.error.issues }, 400);
	}

	const { title, column, body: taskBody, tags } = parsed.data;
	const db = deps.getDb(c.env);

	// Get max position in target column
	const maxRow = await db
		.prepare('SELECT MAX(position) as maxPos FROM board_tasks WHERE "column" = ?')
		.bind(column)
		.first<{ maxPos: number | null }>();
	const position = (maxRow?.maxPos ?? 0) + 1;

	const id = crypto.randomUUID().replace(/-/g, "");
	const now = new Date().toISOString().replace("T", " ").slice(0, 19);

	await db
		.prepare(
			'INSERT INTO board_tasks (id, title, body, "column", position, created_at, updated_at, tags) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
		)
		.bind(id, title, taskBody, column, position, now, now, JSON.stringify(tags))
		.run();

	const task: BoardTask = {
		id,
		title,
		body: taskBody,
		column,
		position,
		created_at: now,
		updated_at: now,
		done_at: null,
		tags: JSON.stringify(tags),
		source: null,
	};

	return c.json({ task }, 201);
}

/**
 * PUT /board/api/tasks/:id — update a task
 */
export async function updateTask(
	c: Context<{ Bindings: Env }>,
	deps: BoardApiDeps = defaultDeps,
): Promise<Response> {
	const id = c.req.param("id");
	const idParsed = IdParamSchema.safeParse(id);
	if (!idParsed.success) {
		return c.json({ error: "Invalid task ID" }, 400);
	}

	const body = await c.req.json().catch(() => null);
	const parsed = UpdateTaskSchema.safeParse(body);
	if (!parsed.success) {
		return c.json({ error: "Invalid request body", details: parsed.error.issues }, 400);
	}

	const db = deps.getDb(c.env);

	// Build dynamic SET clause
	const sets: string[] = [];
	const values: unknown[] = [];
	if (parsed.data.title !== undefined) {
		sets.push("title = ?");
		values.push(parsed.data.title);
	}
	if (parsed.data.body !== undefined) {
		sets.push("body = ?");
		values.push(parsed.data.body);
	}
	if (parsed.data.tags !== undefined) {
		sets.push("tags = ?");
		values.push(JSON.stringify(parsed.data.tags));
	}
	sets.push("updated_at = datetime('now')");

	const sql = `UPDATE board_tasks SET ${sets.join(", ")} WHERE id = ?`;
	values.push(idParsed.data);

	await db
		.prepare(sql)
		.bind(...values)
		.run();

	const task = await db
		.prepare("SELECT * FROM board_tasks WHERE id = ?")
		.bind(idParsed.data)
		.first();
	if (!task) {
		return c.json({ error: "Task not found" }, 404);
	}

	return c.json({ task });
}

/**
 * PATCH /board/api/tasks/:id/move — move task to column/position
 */
export async function moveTask(
	c: Context<{ Bindings: Env }>,
	deps: BoardApiDeps = defaultDeps,
): Promise<Response> {
	const id = c.req.param("id");
	const idParsed = IdParamSchema.safeParse(id);
	if (!idParsed.success) {
		return c.json({ error: "Invalid task ID" }, 400);
	}

	const body = await c.req.json().catch(() => null);
	const parsed = MoveTaskSchema.safeParse(body);
	if (!parsed.success) {
		return c.json({ error: "Invalid request body", details: parsed.error.issues }, 400);
	}

	const db = deps.getDb(c.env);
	const { column, afterId, position: positionHint } = parsed.data;

	// Get current task to check if moving from 'done'
	const currentTask = await db
		.prepare("SELECT * FROM board_tasks WHERE id = ?")
		.bind(idParsed.data)
		.first<BoardTask>();
	if (!currentTask) {
		return c.json({ error: "Task not found" }, 404);
	}

	let position: number;
	if (afterId) {
		// Position = midpoint between afterId and next task
		const afterTask = await db
			.prepare("SELECT position FROM board_tasks WHERE id = ?")
			.bind(afterId)
			.first<{ position: number }>();
		if (!afterTask) {
			return c.json({ error: "afterId task not found" }, 404);
		}

		const nextTask = await db
			.prepare(
				'SELECT position FROM board_tasks WHERE "column" = ? AND position > ? ORDER BY position LIMIT 1',
			)
			.bind(column, afterTask.position)
			.first<{ position: number }>();

		position = nextTask ? (afterTask.position + nextTask.position) / 2 : afterTask.position + 1;

		// F10: Renumber column when precision gets too low (gap < 0.001)
		if (nextTask && Math.abs(position - afterTask.position) < 0.001) {
			const allInColumn = await db
				.prepare('SELECT id FROM board_tasks WHERE "column" = ? ORDER BY position')
				.bind(column)
				.all<{ id: string }>();
			const renumberStmts = (allInColumn.results ?? []).map((row, i) =>
				db.prepare("UPDATE board_tasks SET position = ? WHERE id = ?").bind((i + 1) * 1.0, row.id),
			);
			await db.batch(renumberStmts);
			// Recompute position after renumbering
			const afterRenumbered = await db
				.prepare("SELECT position FROM board_tasks WHERE id = ?")
				.bind(afterId)
				.first<{ position: number }>();
			const nextRenumbered = await db
				.prepare(
					'SELECT position FROM board_tasks WHERE "column" = ? AND position > ? ORDER BY position LIMIT 1',
				)
				.bind(column, afterRenumbered?.position ?? 0)
				.first<{ position: number }>();
			position = nextRenumbered
				? ((afterRenumbered?.position ?? 0) + nextRenumbered.position) / 2
				: (afterRenumbered?.position ?? 0) + 1;
		}
	} else if (positionHint === "top") {
		// Position = min in target column - 1
		const minRow = await db
			.prepare('SELECT MIN(position) as minPos FROM board_tasks WHERE "column" = ?')
			.bind(column)
			.first<{ minPos: number | null }>();
		position = (minRow?.minPos ?? 1) - 1;
	} else {
		// Position = max in target column + 1 (covers "bottom" and default)
		const maxRow = await db
			.prepare('SELECT MAX(position) as maxPos FROM board_tasks WHERE "column" = ?')
			.bind(column)
			.first<{ maxPos: number | null }>();
		position = (maxRow?.maxPos ?? 0) + 1;
	}

	// Handle done_at transitions
	let doneAt: string | null = currentTask.done_at;
	if (column === "done" && currentTask.column !== "done") {
		doneAt = new Date().toISOString().replace("T", " ").slice(0, 19);
	} else if (column !== "done" && currentTask.column === "done") {
		doneAt = null;
	}

	await db
		.prepare(
			"UPDATE board_tasks SET \"column\" = ?, position = ?, done_at = ?, updated_at = datetime('now') WHERE id = ?",
		)
		.bind(column, position, doneAt, idParsed.data)
		.run();

	const updated = await db
		.prepare("SELECT * FROM board_tasks WHERE id = ?")
		.bind(idParsed.data)
		.first();

	if (!updated) {
		return c.json({ error: "Task not found after move" }, 404);
	}

	return c.json({ task: updated });
}

/**
 * DELETE /board/api/tasks/:id — delete a task
 */
export async function deleteTask(
	c: Context<{ Bindings: Env }>,
	deps: BoardApiDeps = defaultDeps,
): Promise<Response> {
	const id = c.req.param("id");
	const idParsed = IdParamSchema.safeParse(id);
	if (!idParsed.success) {
		return c.json({ error: "Invalid task ID" }, 400);
	}

	const db = deps.getDb(c.env);
	await db.prepare("DELETE FROM board_tasks WHERE id = ?").bind(idParsed.data).run();

	return c.json({ deleted: true });
}

/**
 * POST /board/api/tasks/seed — seed from TASKS.md (idempotent)
 */
export async function seedTasks(
	c: Context<{ Bindings: Env }>,
	deps: BoardApiDeps = defaultDeps,
): Promise<Response> {
	const db = deps.getDb(c.env);

	// Idempotent: skip if tasks already exist
	const existing = await db
		.prepare("SELECT COUNT(*) as count FROM board_tasks")
		.first<{ count: number }>();
	if (existing && existing.count > 0) {
		return c.json({ seeded: 0 });
	}

	let markdown: string | null;
	try {
		markdown = await deps.readTasksMd(c.env);
	} catch (err) {
		return c.json(
			{ error: `Failed to read TASKS.md: ${err instanceof Error ? err.message : "unknown"}` },
			500,
		);
	}
	if (!markdown) {
		return c.json({ error: "TASKS.md not found" }, 404);
	}

	const result = parseTasks(markdown);
	const { tasks } = result;
	if (tasks.length === 0) {
		return c.json({
			seeded: 0,
			expected: 0,
			skippedLines: result.skippedLines,
			unknownSections: result.unknownSections,
		});
	}

	// Batch insert
	const stmts = tasks.map((t) =>
		db
			.prepare(
				'INSERT INTO board_tasks (id, title, body, "column", position, created_at, updated_at, done_at, tags, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
			)
			.bind(
				t.id,
				t.title,
				t.body,
				t.column,
				t.position,
				t.created_at,
				t.updated_at,
				t.done_at,
				t.tags,
				t.source,
			),
	);

	await db.batch(stmts);

	const insertedCount = await db
		.prepare("SELECT COUNT(*) as count FROM board_tasks WHERE source = 'seed:TASKS.md'")
		.first<{ count: number }>();
	const actualCount = insertedCount?.count ?? 0;

	return c.json({
		seeded: actualCount,
		expected: tasks.length,
		skippedLines: result.skippedLines,
		unknownSections: result.unknownSections,
	});
}
