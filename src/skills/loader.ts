/**
 * Three-tier skill loader — Registry → Bundle → Runtime
 *
 * Registry (KV): Skill metadata — name, description, container path, available tools
 * Bundle (R2):   Skill content — SKILL.md prompt, scripts, configs
 * Runtime:       Container /root/skills/ — extracted skill files (R2 mount)
 *
 * The loader fetches metadata from KV and prompt content from R2,
 * then builds a system prompt section for the agent loop.
 */

import { z } from "zod";
import type { ToolDefinition } from "../tools/registry";
import { listTools } from "../tools/registry";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export const SkillMetadataSchema = z.object({
	name: z.string(),
	description: z.string(),
	/** Path inside the container where skill files are mounted */
	containerPath: z.string(),
	/** R2 key for the skill prompt (SKILL.md) */
	r2PromptKey: z.string(),
	/** Tool names this skill can use (subset of registered tools) */
	tools: z.array(z.string()).default([]),
	/** SHA-256 hash of SKILL.md content for integrity verification */
	promptHash: z.string().optional(),
	/** Workspace doc paths to load for this skill (e.g. ["SOUL.md", "tools/comms.md"]).
	 *  If omitted or empty, all docs loaded (backward compat). */
	contextDocs: z.array(z.string().min(1)).optional(),
});

export type SkillMetadata = z.infer<typeof SkillMetadataSchema>;

/** Built skill context ready for injection into the model prompt */
export interface SkillContext {
	metadata: SkillMetadata;
	prompt: string;
	availableTools: ToolDefinition[];
	/** Workspace doc paths scoped to this skill (from metadata). Undefined = all docs. */
	contextDocs?: string[];
}

// ---------------------------------------------------------------------------
// Skill integrity verification
// ---------------------------------------------------------------------------

export async function computeSkillHash(content: string): Promise<string> {
	const encoded = new TextEncoder().encode(content);
	const hashBuffer = await crypto.subtle.digest("SHA-256", encoded);
	const hashArray = Array.from(new Uint8Array(hashBuffer));
	return hashArray.map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------------------------------------------------------------------------
// Default skill registry (KV fallback for bootstrapping)
// ---------------------------------------------------------------------------

const DEFAULT_SKILLS: SkillMetadata[] = [
	{
		name: "comprehensive-update",
		description: "Daily comprehensive briefing: email, calendar, meetings, news",
		containerPath: "/root/skills/comprehensive-update",
		r2PromptKey: "skills/comprehensive-update/SKILL.md",
		tools: [
			"google_gmail_list",
			"google_calendar_events",
			"google_calendar_list",
			"google_drive_list",
			"list_granola_meetings",
			"get_granola_meeting",
			"query_granola_meetings",
			"brave_search",
			"search_jira",
			"get_jira_issue",
			"send_telegram_message",
			"transition_jira_issue",
			"update_jira_issue",
			"add_jira_comment",
			"rank_jira_issue",
			"get_jira_board",
			"schedule_task",
			"list_scheduled_tasks",
			"cancel_scheduled_task",
			"set_proactive_mode",
			"list_board_tasks",
		],
	},
	{
		name: "daily-briefing",
		description: "Morning briefing: today's calendar, unread count, priorities",
		containerPath: "/root/skills/daily-briefing",
		r2PromptKey: "skills/daily-briefing/SKILL.md",
		tools: [
			"google_gmail_list",
			"google_calendar_events",
			"google_calendar_list",
			"list_granola_meetings",
			"get_granola_meeting",
			"brave_search",
			"search_jira",
			"send_telegram_message",
			"get_jira_board",
			"schedule_task",
			"list_scheduled_tasks",
			"cancel_scheduled_task",
			"set_proactive_mode",
			"list_board_tasks",
		],
		contextDocs: [
			"SOUL.md",
			"USER.md",
			"IDENTITY.md",
			"tools/google.md",
			"tools/comms.md",
			"agents/workflows.md",
		],
	},
	{
		name: "proactive-check",
		description: "Lightweight follow-up check for a specific scheduled task",
		containerPath: "/root/skills/proactive-check",
		r2PromptKey: "skills/proactive-check/SKILL.md",
		tools: [
			"search_jira",
			"get_jira_issue",
			"get_jira_board",
			"google_gmail_list",
			"google_calendar_events",
			"google_calendar_list",
			"list_granola_meetings",
			"brave_search",
			"send_telegram_message",
			"schedule_task",
			"list_scheduled_tasks",
			"cancel_scheduled_task",
			"set_proactive_mode",
			"list_board_tasks",
			"mem_search",
			"mem_observe",
		],
		contextDocs: ["SOUL.md", "USER.md", "TASKS.md", "tools/comms.md"],
	},
];

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Load skill metadata from KV, falling back to built-in defaults.
 * Returns null if the skill is not found.
 */
export async function loadSkillMetadata(
	skillName: string,
	kv: KVNamespace,
): Promise<SkillMetadata | null> {
	// Try KV first (runtime registry)
	const kvData = await kv.get(`skill:${skillName}`, "json");
	if (kvData) {
		const parsed = SkillMetadataSchema.safeParse(kvData);
		if (parsed.success) return parsed.data;
		console.warn(
			`[skill-loader] Invalid KV metadata for "${skillName}" — falling back to defaults. Validation errors: ${JSON.stringify(parsed.error.issues)}`,
		);
	}

	// Fall back to built-in defaults
	return DEFAULT_SKILLS.find((s) => s.name === skillName) ?? null;
}

/**
 * Load skill prompt content from R2.
 * Returns null if the skill prompt is not found.
 */
export async function loadSkillPrompt(r2Key: string, r2Skills: R2Bucket): Promise<string | null> {
	const obj = await r2Skills.get(r2Key);
	if (!obj) return null;
	return obj.text();
}

/**
 * Load a complete skill context: metadata + prompt + available tools.
 * Throws if the skill or its prompt cannot be found.
 */
export async function loadSkillContext(
	skillName: string,
	kv: KVNamespace,
	r2Skills: R2Bucket,
): Promise<SkillContext> {
	const metadata = await loadSkillMetadata(skillName, kv);
	if (!metadata) {
		throw new Error(`Skill "${skillName}" not found in registry or defaults`);
	}

	const prompt = await loadSkillPrompt(metadata.r2PromptKey, r2Skills);
	if (!prompt) {
		throw new Error(`Skill prompt not found in R2: ${metadata.r2PromptKey}`);
	}

	// Verify prompt integrity if hash is specified (Invariant: skill bundle integrity)
	if (metadata.promptHash) {
		const actualHash = await computeSkillHash(prompt);
		if (actualHash !== metadata.promptHash) {
			throw new Error(
				`Skill "${skillName}" integrity check failed: hash mismatch (expected ${metadata.promptHash.slice(0, 8)}..., got ${actualHash.slice(0, 8)}...)`,
			);
		}
	}

	// Filter registered tools to only those the skill declares
	const allTools = listTools();
	const availableTools =
		metadata.tools.length > 0 ? allTools.filter((t) => metadata.tools.includes(t.name)) : allTools;

	return {
		metadata,
		prompt,
		availableTools,
		...(metadata.contextDocs ? { contextDocs: metadata.contextDocs } : {}),
	};
}

/**
 * Build a system prompt section describing available tools for the model.
 * Format matches OpenAI function calling conventions.
 */
export function buildToolsPromptSection(tools: ToolDefinition[]): string {
	if (tools.length === 0) return "";

	const toolDescs = tools.map((t) => `- **${t.name}**: ${t.description}`);

	return [
		"## Available Tools",
		"",
		"You can call the following tools. The Worker will execute them on your behalf.",
		"To call a tool, respond with a JSON block:",
		"```json",
		'{"tool": "tool_name", "args": {...}}',
		"```",
		"",
		...toolDescs,
	].join("\n");
}
