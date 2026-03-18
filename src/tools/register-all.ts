import type { ToolDefinition, ToolResult } from "./registry";
import { TOOL_REGISTRY } from "./registry";

import { braveSearchTool } from "./brave-search";
import { delegateCodeTaskTool } from "./delegate-code-task";
import { createCalendarEventTool, sendEmailTool } from "./google-write";
import { getGranolaMeetingTool, listGranolaMeetingsTool } from "./granola";
import { createJiraIssueTool, getJiraIssueTool, searchJiraTool } from "./jira";
import { sendTelegramMessageTool } from "./telegram";

/**
 * Adapts a strongly-typed tool handler to the generic ToolDefinition handler signature.
 * All handlers do Zod validation internally, so unknown args/env is safe at runtime.
 */
function asToolDef(
	tool: {
		name: string;
		description: string;
		inputSchema: ToolDefinition["inputSchema"];
		requiresHitl: boolean;
		credentialKey?: string;
		handler: (...args: never[]) => Promise<ToolResult>;
	},
	service: string,
): ToolDefinition {
	return {
		name: tool.name,
		description: tool.description,
		inputSchema: tool.inputSchema,
		requiresHitl: tool.requiresHitl,
		credentialKey: tool.credentialKey,
		service,
		handler: tool.handler as (args: unknown, env: unknown) => Promise<ToolResult>,
	};
}

const ALL_TOOLS: ToolDefinition[] = [
	// Jira (3 tools)
	asToolDef(searchJiraTool, "jira"),
	asToolDef(getJiraIssueTool, "jira"),
	asToolDef(createJiraIssueTool, "jira"),

	// Granola (2 tools)
	asToolDef(listGranolaMeetingsTool, "granola"),
	asToolDef(getGranolaMeetingTool, "granola"),

	// Brave Search (1 tool)
	asToolDef(braveSearchTool, "brave"),

	// Google Write (2 tools)
	asToolDef(sendEmailTool, "google"),
	asToolDef(createCalendarEventTool, "google"),

	// Telegram (1 tool)
	asToolDef(sendTelegramMessageTool, "telegram"),

	// Code Container (1 tool)
	asToolDef(delegateCodeTaskTool, "code-container"),
];

export function registerAllTools(): void {
	for (const tool of ALL_TOOLS) {
		TOOL_REGISTRY.set(tool.name, tool);
	}
}
