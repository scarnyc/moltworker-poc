import { z } from "zod";
import { DEFAULT_TOOL_POLICY, evaluateToolPolicy } from "../security/tool-policy";
import { listTools } from "./registry";

const RuntimeInfoSchema = z.object({});

export async function getRuntimeInfo(
	_args: z.infer<typeof RuntimeInfoSchema>,
	_env: unknown,
): Promise<{ content: string }> {
	const tools = listTools();
	const toolSummary = tools.map((t) => {
		const policy = evaluateToolPolicy(DEFAULT_TOOL_POLICY, t.name, {});
		return { name: t.name, policy, service: t.service };
	});

	const result = {
		tools: toolSummary,
		runtime: {
			version: "wave-15",
			worker: "moltworker",
			toolCount: tools.length,
		},
	};

	return { content: JSON.stringify(result) };
}

export const getRuntimeInfoTool = {
	name: "get_runtime_info",
	description:
		"Get runtime information: available tools, their policy tiers, and session metadata. Read-only introspection.",
	inputSchema: RuntimeInfoSchema,
	requiresHitl: false as const,
	handler: getRuntimeInfo,
};
