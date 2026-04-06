import type { ToolDefinition, ToolResult } from "./registry";
import { TOOL_REGISTRY } from "./registry";

import { proposeActionPlanTool } from "./action-plan";
import { batchWebActionTool } from "./batch-web-action";
import {
	completeBoardTaskTool,
	createBoardTaskTool,
	listBoardTasksTool,
	moveBoardTaskTool,
	updateBoardTaskTool,
} from "./board";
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
import { queryLibraryDocsTool, resolveLibraryIdTool } from "./context7";
import { getCurrentDatetimeTool } from "./datetime";
import { delegateCodeTaskTool } from "./delegate-code-task";
import { gitPushTool } from "./git";
import { docsAppendTool, docsCreateTool, docsReadTool, docsUpdateTool } from "./google-docs";
import { calendarEventsTool, calendarListTool, driveListTool, gmailListTool } from "./google-read";
import { createCalendarEventTool, sendEmailTool } from "./google-write";
import {
	getGranolaMeetingTool,
	listGranolaMeetingsTool,
	queryGranolaMeetingsTool,
} from "./granola";
import {
	addJiraCommentTool,
	createJiraIssueTool,
	getJiraBoardTool,
	getJiraIssueTool,
	rankJiraIssueTool,
	searchJiraTool,
	transitionJiraIssueTool,
	updateJiraIssueTool,
} from "./jira";
import { memObserveTool } from "./mem-observe";
import { memSearchTool } from "./mem-search";
import { setProactiveModeTool } from "./proactive-mode";
import { getRuntimeInfoTool } from "./runtime-info";
import { cancelScheduledTaskTool, listScheduledTasksTool, scheduleTaskTool } from "./schedule-task";
import { sendTelegramMessageTool } from "./telegram";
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
		summarizable?: boolean;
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
		summarizable: tool.summarizable,
		service,
		handler: tool.handler as (args: unknown, env: unknown) => Promise<ToolResult>,
	};
}

const ALL_TOOLS: ToolDefinition[] = [
	// Jira (8 tools)
	asToolDef(searchJiraTool, "jira"),
	asToolDef(getJiraIssueTool, "jira"),
	asToolDef(createJiraIssueTool, "jira"),
	asToolDef(transitionJiraIssueTool, "jira"),
	asToolDef(updateJiraIssueTool, "jira"),
	asToolDef(addJiraCommentTool, "jira"),
	asToolDef(rankJiraIssueTool, "jira"),
	asToolDef(getJiraBoardTool, "jira"),

	// Granola (3 tools)
	asToolDef(listGranolaMeetingsTool, "granola"),
	asToolDef(getGranolaMeetingTool, "granola"),
	asToolDef(queryGranolaMeetingsTool, "granola"),

	// Brave Search (1 tool)
	asToolDef(braveSearchTool, "brave"),

	// Google Read (4 tools — Worker-side, credential injection)
	asToolDef(gmailListTool, "google"),
	asToolDef(calendarEventsTool, "google"),
	asToolDef(calendarListTool, "google"),
	asToolDef(driveListTool, "google"),

	// Google Write (2 tools)
	asToolDef(sendEmailTool, "google"),
	asToolDef(createCalendarEventTool, "google"),

	// Google Docs (4 tools — Worker-side, credential injection)
	asToolDef(docsReadTool, "google"),
	asToolDef(docsCreateTool, "google"),
	asToolDef(docsAppendTool, "google"),
	asToolDef(docsUpdateTool, "google"),

	// Telegram (1 tool)
	asToolDef(sendTelegramMessageTool, "telegram"),

	// Code Container (1 tool)
	asToolDef(delegateCodeTaskTool, "code-container"),

	// Git (1 tool)
	asToolDef(gitPushTool, "git"),

	// Batch Web Action (1 tool — orchestrates browser + search)
	asToolDef(batchWebActionTool, "browser"),

	// Browser (7 tools — CF Browser Rendering)
	asToolDef(browserNavigateTool, "browser"),
	asToolDef(browserSnapshotTool, "browser"),
	asToolDef(browserClickTool, "browser"),
	asToolDef(browserFillTool, "browser"),
	asToolDef(browserSelectTool, "browser"),
	asToolDef(browserScreenshotTool, "browser"),
	asToolDef(browserEvaluateTool, "browser"),

	// Memory (2 tools)
	asToolDef(memSearchTool, "memory"),
	asToolDef(memObserveTool, "memory"),

	// Workspace (1 tool — R2-backed directory listing)
	asToolDef(workspaceLsTool, "workspace"),

	// HITL Confirmation (1 tool — read-only, auto-approved)
	asToolDef(checkConfirmationTool, "confirmation"),

	// Runtime (2 tools — read-only introspection)
	asToolDef(getRuntimeInfoTool, "runtime"),
	asToolDef(getCurrentDatetimeTool, "runtime"),

	// Action Plans (1 tool — multi-step approval bundles)
	asToolDef(proposeActionPlanTool, "planning"),

	// Scheduling (4 tools — proactive agency)
	asToolDef(scheduleTaskTool, "scheduling"),
	asToolDef(cancelScheduledTaskTool, "scheduling"),
	asToolDef(listScheduledTasksTool, "scheduling"),
	asToolDef(setProactiveModeTool, "scheduling"),

	// Context7 Documentation (2 tools — external MCP, read-only)
	asToolDef(resolveLibraryIdTool, "external:context7"),
	asToolDef(queryLibraryDocsTool, "external:context7"),

	// Board (5 tools — D1-backed Kanban board)
	asToolDef(listBoardTasksTool, "board"),
	asToolDef(createBoardTaskTool, "board"),
	asToolDef(updateBoardTaskTool, "board"),
	asToolDef(moveBoardTaskTool, "board"),
	asToolDef(completeBoardTaskTool, "board"),
];

export function registerAllTools(): void {
	for (const tool of ALL_TOOLS) {
		TOOL_REGISTRY.set(tool.name, tool);
	}
}
