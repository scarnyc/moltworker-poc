/**
 * delegate_code_task MCP tool
 *
 * Delegates a coding task to the Code Container (Claude Code CLI).
 * Requires dual HITL approval:
 *   1. Approve the task before the container is spawned
 *   2. Approve the git push after the container completes
 *
 * The Code Container runs with enableInternet=true for npm/pip/git,
 * but receives NO service credentials. Git push is executed by the
 * Worker using CODE_DEPLOY_KEY (never visible to the container).
 */

import { z } from "zod";
import { handleCodeDelegation } from "../handlers/code-delegation";
import type { Env } from "../types";

export const DelegateCodeTaskSchema = z.object({
	task: z
		.string()
		.min(10, "Task description must be at least 10 characters")
		.max(5000, "Task description must not exceed 5000 characters"),
	repo: z
		.string()
		.regex(/^[\w-]+\/[\w.-]+$/, "Repo must be in org/repo format (e.g. myorg/myrepo)"),
});

type DelegateCodeTaskArgs = z.infer<typeof DelegateCodeTaskSchema>;

async function delegateCodeTaskHandler(
	args: DelegateCodeTaskArgs,
	env: Env,
): Promise<{ content: string }> {
	const input = DelegateCodeTaskSchema.parse(args);
	const result = await handleCodeDelegation(env, input);
	return { content: JSON.stringify(result) };
}

export const delegateCodeTaskTool = {
	name: "delegate_code_task",
	description:
		"Delegate a coding task to the Code Container (Claude Code CLI). " +
		"Requires HITL approval before the task starts, and a second HITL " +
		"approval before pushing any git changes. The container has internet " +
		"access for npm/pip/git but receives no service credentials.",
	inputSchema: DelegateCodeTaskSchema,
	requiresHitl: true as const,
	credentialKey: undefined,
	handler: delegateCodeTaskHandler as (args: unknown, env: unknown) => Promise<{ content: string }>,
};
