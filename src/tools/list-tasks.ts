import { ListTasksSchema } from "../schemas/task-mutation";
import { listTasks } from "../services/task-manager";
import type { Env } from "../types";

export const listTasksTool = {
	name: "list_tasks",
	description: "List tasks, optionally filtered by section (active, waiting_on, someday, done)",
	inputSchema: ListTasksSchema,
	requiresHitl: false as const,
	credentialKey: undefined,

	async handler(args: unknown, env: Pick<Env, "DB">): Promise<{ content: string }> {
		const parsed = ListTasksSchema.parse(args);
		const tasks = await listTasks(env.DB, parsed.section);
		return { content: JSON.stringify({ tasks }) };
	},
};
