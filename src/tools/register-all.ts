import type { ToolDefinition, ToolResult } from "./registry";
import { TOOL_REGISTRY } from "./registry";

import { braveSearchTool } from "./brave-search";
import {
	browserClickTool,
	browserEvaluateTool,
	browserFillTool,
	browserNavigateTool,
	browserScreenshotTool,
	browserSelectTool,
	browserSnapshotTool,
} from "./browser";
import { checkConfirmationTool } from "./check-confirmation";
import { createTaskTool } from "./create-task";
import { delegateCodeTaskTool } from "./delegate-code-task";
import { deleteTaskTool } from "./delete-task";
import {
	calendarEventsTool,
	calendarListTool,
	driveListTool,
	gmailListTool,
	keepGetTool,
	keepListTool,
} from "./google-read";
import {
	createCalendarEventTool,
	createKeepNoteTool,
	deleteKeepNoteTool,
	sendEmailTool,
} from "./google-write";
import {
	getGranolaMeetingTool,
	listGranolaMeetingsTool,
	queryGranolaMeetingsTool,
} from "./granola";
import { createJiraIssueTool, getJiraIssueTool, searchJiraTool } from "./jira";
import { listTasksTool } from "./list-tasks";
import { memSearchTool } from "./mem-search";
import { sendTelegramMessageTool } from "./telegram";
import { updateTaskTool } from "./update-task";
import { workspaceLsTool } from "./workspace-ls";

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

	// Granola (3 tools)
	asToolDef(listGranolaMeetingsTool, "granola"),
	asToolDef(getGranolaMeetingTool, "granola"),
	asToolDef(queryGranolaMeetingsTool, "granola"),

	// Brave Search (1 tool)
	asToolDef(braveSearchTool, "brave"),

	// Google Read (6 tools — Worker-side, credential injection)
	asToolDef(gmailListTool, "google"),
	asToolDef(calendarEventsTool, "google"),
	asToolDef(calendarListTool, "google"),
	asToolDef(driveListTool, "google"),
	asToolDef(keepListTool, "google"),
	asToolDef(keepGetTool, "google"),

	// Google Write (4 tools)
	asToolDef(sendEmailTool, "google"),
	asToolDef(createCalendarEventTool, "google"),
	asToolDef(createKeepNoteTool, "google"),
	asToolDef(deleteKeepNoteTool, "google"),

	// Telegram (1 tool)
	asToolDef(sendTelegramMessageTool, "telegram"),

	// Code Container (1 tool)
	asToolDef(delegateCodeTaskTool, "code-container"),

	// Task Manager (4 tools)
	asToolDef(listTasksTool, "tasks"),
	asToolDef(createTaskTool, "tasks"),
	asToolDef(updateTaskTool, "tasks"),
	asToolDef(deleteTaskTool, "tasks"),

	// Browser (7 tools — CF Browser Rendering)
	asToolDef(browserNavigateTool, "browser"),
	asToolDef(browserSnapshotTool, "browser"),
	asToolDef(browserClickTool, "browser"),
	asToolDef(browserFillTool, "browser"),
	asToolDef(browserSelectTool, "browser"),
	asToolDef(browserScreenshotTool, "browser"),
	asToolDef(browserEvaluateTool, "browser"),

	// Memory (1 tool)
	asToolDef(memSearchTool, "memory"),

	// Workspace (1 tool — R2-backed directory listing)
	asToolDef(workspaceLsTool, "workspace"),

	// HITL Confirmation (1 tool — read-only, auto-approved)
	asToolDef(checkConfirmationTool, "confirmation"),
];

export function registerAllTools(): void {
	for (const tool of ALL_TOOLS) {
		TOOL_REGISTRY.set(tool.name, tool);
	}
}
