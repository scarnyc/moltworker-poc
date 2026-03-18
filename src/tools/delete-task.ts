import { DeleteTaskSchema } from "../schemas/task-mutation";
import { deleteTask } from "../services/task-manager";
import type { Env } from "../types";

export const deleteTaskTool = {
	name: "delete_task",
	description: "Delete a task by ID. Requires HITL confirmation.",
	inputSchema: DeleteTaskSchema,
	requiresHitl: true as const,
	credentialKey: undefined,

	async handler(args: unknown, env: Pick<Env, "DB">): Promise<{ content: string }> {
		const parsed = DeleteTaskSchema.parse(args);
		await deleteTask(env.DB, parsed.id);
		return { content: JSON.stringify({ deleted: true, id: parsed.id }) };
	},
};
