import type { CreateTaskInput, UpdateTaskInput } from "../schemas/task-mutation";

export interface Task {
	id: string;
	section: string;
	text: string;
	priority: number;
	created_at: string;
	updated_at: string;
	done_at: string | null;
	metadata: string;
}

export async function createTask(db: D1Database, input: CreateTaskInput): Promise<Task> {
	const id = Array.from(crypto.getRandomValues(new Uint8Array(16)))
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");

	try {
		const result = await db
			.prepare(
				`INSERT INTO tasks (id, section, text, priority, metadata)
       VALUES (?, ?, ?, ?, ?)
       RETURNING *`,
			)
			.bind(id, input.section, input.text, input.priority, JSON.stringify(input.metadata))
			.first<Task>();

		if (!result) throw new Error("Failed to create task");
		return result;
	} catch (err) {
		console.error("[task-manager] D1 error:", err instanceof Error ? err.message : err);
		throw new Error("Task operation failed");
	}
}

export async function listTasks(db: D1Database, section?: string): Promise<Task[]> {
	if (section) {
		const result = await db
			.prepare(
				`SELECT * FROM tasks WHERE section = ?
         ORDER BY priority DESC, updated_at DESC`,
			)
			.bind(section)
			.all<Task>();
		return result.results;
	}
	const result = await db
		.prepare("SELECT * FROM tasks ORDER BY priority DESC, updated_at DESC")
		.all<Task>();
	return result.results;
}

export async function getTask(db: D1Database, id: string): Promise<Task | null> {
	return db.prepare("SELECT * FROM tasks WHERE id = ?").bind(id).first<Task>();
}

export async function updateTask(db: D1Database, input: UpdateTaskInput): Promise<Task> {
	const existing = await getTask(db, input.id);
	if (!existing) throw new Error("Task not found");

	const newSection = input.section ?? existing.section;
	const doneAt = newSection === "done" ? (existing.done_at ?? new Date().toISOString()) : null;

	try {
		const result = await db
			.prepare(
				`UPDATE tasks
       SET text = ?, section = ?, priority = ?, metadata = ?,
           updated_at = datetime('now'), done_at = ?
       WHERE id = ?
       RETURNING *`,
			)
			.bind(
				input.text ?? existing.text,
				newSection,
				input.priority ?? existing.priority,
				input.metadata ? JSON.stringify(input.metadata) : existing.metadata,
				doneAt,
				input.id,
			)
			.first<Task>();

		if (!result) throw new Error("Failed to update task");
		return result;
	} catch (err) {
		console.error("[task-manager] D1 error:", err instanceof Error ? err.message : err);
		throw new Error("Task operation failed");
	}
}

export async function deleteTask(db: D1Database, id: string): Promise<void> {
	const existing = await getTask(db, id);
	if (!existing) throw new Error("Task not found");

	try {
		await db.prepare("DELETE FROM tasks WHERE id = ?").bind(id).run();
	} catch (err) {
		console.error("[task-manager] D1 error:", err instanceof Error ? err.message : err);
		throw new Error("Task operation failed");
	}
}
