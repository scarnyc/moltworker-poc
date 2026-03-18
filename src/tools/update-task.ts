import { UpdateTaskSchema } from "../schemas/task-mutation";
import { updateTask } from "../services/task-manager";
import type { Env } from "../types";

export const updateTaskTool = {
	name: "update_task",
	description: "Update an existing task. Requires HITL confirmation.",
	inputSchema: UpdateTaskSchema,
	requiresHitl: true as const,
	credentialKey: undefined,

	async handler(args: unknown, env: Pick<Env, "DB">): Promise<{ content: string }> {
		const parsed = UpdateTaskSchema.parse(args);
		const task = await updateTask(env.DB, parsed);
		return { content: JSON.stringify({ task }) };
	},
};
