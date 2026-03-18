import type { z } from "zod";

export interface ToolResult {
	content: string;
	isError?: boolean;
}

export interface ToolDefinition {
	name: string;
	description: string;
	inputSchema: z.ZodType;
	handler: (args: unknown, env: unknown) => Promise<ToolResult>;
	requiresHitl: boolean;
	service: string;
	credentialKey?: string; // Key in Env for credential injection
}

// Start with empty registry — tools are registered in Task 5
export const TOOL_REGISTRY = new Map<string, ToolDefinition>();

export function registerTool(tool: ToolDefinition): void {
	TOOL_REGISTRY.set(tool.name, tool);
}

export function getTool(name: string): ToolDefinition | undefined {
	return TOOL_REGISTRY.get(name);
}

export function listTools(): ToolDefinition[] {
	return Array.from(TOOL_REGISTRY.values());
}

export function isToolSensitive(name: string): boolean {
	const tool = TOOL_REGISTRY.get(name);
	return tool?.requiresHitl ?? false;
}

/**
 * MCP tools/list response shape.
 * Returns tool definitions in MCP protocol format.
 */
export function mcpToolsList(): {
	tools: Array<{
		name: string;
		description: string;
		inputSchema: Record<string, unknown>;
	}>;
} {
	return {
		tools: listTools().map((t) => ({
			name: t.name,
			description: t.description,
			inputSchema: zodToJsonSchema(t.inputSchema),
		})),
	};
}

/** Convert Zod schema to JSON Schema (simplified) */
function zodToJsonSchema(schema: z.ZodType): Record<string, unknown> {
	if ("_def" in schema && typeof schema._def === "object") {
		return JSON.parse(JSON.stringify(schema._def));
	}
	return { type: "object" };
}
