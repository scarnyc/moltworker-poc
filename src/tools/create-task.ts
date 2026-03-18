import { CreateTaskSchema } from "../schemas/task-mutation";
import { createTask } from "../services/task-manager";
import type { Env } from "../types";

export const createTaskTool = {
	name: "create_task",
	description: "Create a new task. Requires HITL confirmation.",
	inputSchema: CreateTaskSchema,
	requiresHitl: true as const,
	credentialKey: undefined,

	async handler(args: unknown, env: Pick<Env, "DB">): Promise<{ content: string }> {
		const parsed = CreateTaskSchema.parse(args);
		const task = await createTask(env.DB, parsed);
		return { content: JSON.stringify({ task }) };
	},
};
