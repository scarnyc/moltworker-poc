import { z } from "zod";
import type { ActionReceipt } from "./registry";

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

const BOARD_COLUMNS = ["critical", "high", "medium", "low", "someday", "done"] as const;

const TaskIdSchema = z
	.string()
	.regex(/^[a-zA-Z0-9_-]+$/)
	.describe("Task ID");

const ColumnSchema = z.enum(BOARD_COLUMNS);

export const ListBoardTasksSchema = z.object({
	column: ColumnSchema.optional().describe("Filter by column (optional)"),
});

export const CreateBoardTaskSchema = z.object({
	title: z.string().min(1).max(1000),
	column: ColumnSchema,
	body: z.string().max(10000).optional(),
	tags: z.array(z.string().max(100)).max(20).optional(),
});

export const UpdateBoardTaskSchema = z.object({
	taskId: TaskIdSchema,
	title: z.string().min(1).max(1000).optional(),
	body: z.string().max(10000).optional(),
	tags: z.array(z.string().max(100)).max(20).optional(),
});

export const MoveBoardTaskSchema = z.object({
	taskId: TaskIdSchema,
	column: ColumnSchema,
});

export const CompleteBoardTaskSchema = z.object({
	taskId: TaskIdSchema,
});

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface BoardEnv {
	DB: {
		prepare: (sql: string) => {
			bind: (...args: unknown[]) => {
				all: () => Promise<{ results: BoardTask[] }>;
				first: () => Promise<BoardTask | null>;
				run: () => Promise<{ success: boolean }>;
			};
			all: () => Promise<{ results: BoardTask[] }>;
			run: () => Promise<{ success: boolean }>;
		};
	};
	WORKER_URL?: string;
}

interface BoardTask {
	id: string;
	title: string;
	body: string | null;
	column: string;
	tags: string | null;
	position: number;
	created_at: string;
	updated_at: string;
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

async function listBoardTasksHandler(
	args: z.infer<typeof ListBoardTasksSchema>,
	env: BoardEnv,
): Promise<{ content: string }> {
	const input = ListBoardTasksSchema.parse(args);

	let tasks: BoardTask[];
	if (input.column) {
		const result = await env.DB.prepare(
			'SELECT * FROM board_tasks WHERE "column" = ? ORDER BY position ASC',
		)
			.bind(input.column)
			.all();
		tasks = result.results;
	} else {
		const result = await env.DB.prepare(
			'SELECT * FROM board_tasks ORDER BY "column", position ASC',
		).all();
		tasks = result.results;
	}

	if (tasks.length === 0) {
		const scope = input.column ? ` in column "${input.column}"` : "";
		return { content: `No tasks found${scope}.` };
	}

	const lines: string[] = [];
	let currentColumn = "";
	for (const task of tasks) {
		if (task.column !== currentColumn) {
			currentColumn = task.column;
			lines.push(`\n## ${currentColumn.toUpperCase()}`);
		}
		const tags = task.tags ? JSON.parse(task.tags) : [];
		const tagStr = tags.length > 0 ? ` [${tags.join(", ")}]` : "";
		lines.push(`- ${task.id}: ${task.title}${tagStr}`);
	}

	return { content: lines.join("\n").trim() };
}

async function createBoardTaskHandler(
	args: z.infer<typeof CreateBoardTaskSchema>,
	env: BoardEnv,
): Promise<{ content: string; receipt: ActionReceipt }> {
	const input = CreateBoardTaskSchema.parse(args);
	const id = `task-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
	const now = new Date().toISOString();
	const tagsJson = input.tags ? JSON.stringify(input.tags) : null;

	// Use MAX(position)+1 for consistent ordering with REST API
	const maxRow = (await env.DB.prepare(
		'SELECT COALESCE(MAX(position), 0) as maxPos FROM board_tasks WHERE "column" = ?',
	)
		.bind(input.column)
		.first()) as { maxPos: number } | null;
	const position = (maxRow?.maxPos ?? 0) + 1;

	await env.DB.prepare(
		'INSERT INTO board_tasks (id, title, body, "column", tags, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
	)
		.bind(id, input.title, input.body ?? null, input.column, tagsJson, position, now, now)
		.run();

	const receipt: ActionReceipt = {
		action: "create_board_task",
		resourceId: id,
		resourceUrl: env.WORKER_URL ? `${env.WORKER_URL}/board` : undefined,
		verified: true,
		verificationNote: `Task created in column "${input.column}"`,
	};

	return {
		content: JSON.stringify({ id, title: input.title, column: input.column }),
		receipt,
	};
}

async function updateBoardTaskHandler(
	args: z.infer<typeof UpdateBoardTaskSchema>,
	env: BoardEnv,
): Promise<{ content: string; receipt: ActionReceipt }> {
	const input = UpdateBoardTaskSchema.parse(args);

	const existing = await env.DB.prepare("SELECT * FROM board_tasks WHERE id = ?")
		.bind(input.taskId)
		.first();

	if (!existing) {
		throw new Error(`Task "${input.taskId}" not found`);
	}

	const updates: string[] = [];
	const values: unknown[] = [];

	if (input.title !== undefined) {
		updates.push("title = ?");
		values.push(input.title);
	}
	if (input.body !== undefined) {
		updates.push("body = ?");
		values.push(input.body);
	}
	if (input.tags !== undefined) {
		updates.push("tags = ?");
		values.push(JSON.stringify(input.tags));
	}

	if (updates.length === 0) {
		return {
			content: "No fields to update.",
			receipt: {
				action: "update_board_task",
				resourceId: input.taskId,
				verified: true,
				verificationNote: "No changes applied",
			},
		};
	}

	updates.push("updated_at = ?");
	values.push(new Date().toISOString());
	values.push(input.taskId);

	await env.DB.prepare(`UPDATE board_tasks SET ${updates.join(", ")} WHERE id = ?`)
		.bind(...values)
		.run();

	const receipt: ActionReceipt = {
		action: "update_board_task",
		resourceId: input.taskId,
		resourceUrl: env.WORKER_URL ? `${env.WORKER_URL}/board` : undefined,
		verified: true,
		verificationNote: `Updated fields: ${updates
			.filter((u) => u !== "updated_at = ?")
			.map((u) => u.split(" = ")[0])
			.join(", ")}`,
	};

	return {
		content: JSON.stringify({ taskId: input.taskId, updated: true }),
		receipt,
	};
}

async function moveBoardTaskHandler(
	args: z.infer<typeof MoveBoardTaskSchema>,
	env: BoardEnv,
): Promise<{ content: string; receipt: ActionReceipt }> {
	const input = MoveBoardTaskSchema.parse(args);

	const existing = await env.DB.prepare("SELECT * FROM board_tasks WHERE id = ?")
		.bind(input.taskId)
		.first();

	if (!existing) {
		throw new Error(`Task "${input.taskId}" not found`);
	}

	const now = new Date().toISOString();
	const doneAt = input.column === "done" ? now : null;

	await env.DB.prepare(
		'UPDATE board_tasks SET "column" = ?, done_at = ?, updated_at = ? WHERE id = ?',
	)
		.bind(input.column, doneAt, now, input.taskId)
		.run();

	return {
		content: JSON.stringify({
			taskId: input.taskId,
			from: existing.column,
			to: input.column,
		}),
		receipt: {
			action: "move_board_task",
			resourceId: input.taskId,
			resourceUrl: env.WORKER_URL ? `${env.WORKER_URL}/board` : undefined,
			verified: true,
			verificationNote: `Moved from "${existing.column}" to "${input.column}"`,
		},
	};
}

async function completeBoardTaskHandler(
	args: z.infer<typeof CompleteBoardTaskSchema>,
	env: BoardEnv,
): Promise<{ content: string; receipt: ActionReceipt }> {
	const input = CompleteBoardTaskSchema.parse(args);

	const existing = await env.DB.prepare("SELECT * FROM board_tasks WHERE id = ?")
		.bind(input.taskId)
		.first();

	if (!existing) {
		throw new Error(`Task "${input.taskId}" not found`);
	}

	const now = new Date().toISOString();

	await env.DB.prepare(
		'UPDATE board_tasks SET "column" = ?, done_at = ?, updated_at = ? WHERE id = ?',
	)
		.bind("done", now, now, input.taskId)
		.run();

	return {
		content: JSON.stringify({
			taskId: input.taskId,
			from: existing.column,
			to: "done",
		}),
		receipt: {
			action: "complete_board_task",
			resourceId: input.taskId,
			resourceUrl: env.WORKER_URL ? `${env.WORKER_URL}/board` : undefined,
			verified: true,
			verificationNote: `Completed from "${existing.column}"`,
		},
	};
}

// ---------------------------------------------------------------------------
// Tool exports
// ---------------------------------------------------------------------------

export const listBoardTasksTool = {
	name: "list_board_tasks",
	description:
		"List tasks on the Kanban board, optionally filtered by column (critical, high, medium, low, someday, done)",
	inputSchema: ListBoardTasksSchema,
	requiresHitl: false as const,
	handler: listBoardTasksHandler,
};

export const createBoardTaskTool = {
	name: "create_board_task",
	description:
		"Create a new task on the Kanban board with a title, priority column, and optional body/tags (requires approval)",
	inputSchema: CreateBoardTaskSchema,
	requiresHitl: true as const,
	handler: createBoardTaskHandler,
};

export const updateBoardTaskTool = {
	name: "update_board_task",
	description: "Update a Kanban board task's title, body, or tags by task ID (requires approval)",
	inputSchema: UpdateBoardTaskSchema,
	requiresHitl: true as const,
	handler: updateBoardTaskHandler,
};

export const moveBoardTaskTool = {
	name: "move_board_task",
	description: "Move a Kanban board task to a different priority column by task ID",
	inputSchema: MoveBoardTaskSchema,
	requiresHitl: false as const,
	handler: moveBoardTaskHandler,
};

export const completeBoardTaskTool = {
	name: "complete_board_task",
	description: "Mark a Kanban board task as done (moves it to the done column) by task ID",
	inputSchema: CompleteBoardTaskSchema,
	requiresHitl: false as const,
	handler: completeBoardTaskHandler,
};
