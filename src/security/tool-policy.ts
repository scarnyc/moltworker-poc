import type {
	ConditionalRule,
	ToolApprovalMode,
	ToolPolicyConfig,
	ToolPolicyEntry,
} from "../types";
import { checkRegexSafety } from "./regex-safety";

/**
 * Default tool policy — three-tier approval model (Rampart-inspired).
 *
 * Every registered MCP tool has an explicit entry. Unknown tools default to 'deny' (fail-closed).
 * Conditional rules allow per-argument overrides (e.g., blocking destructive commands).
 *
 * Note: `container_shell` and `container_git` are container-local MCP tools (container/local-tools.js),
 * not in the Worker MCP registry. They have their own allowlist validation and report to the Worker
 * for audit logging. Neither uses Worker-mediated HITL — their policies are enforced locally.
 * `container_openclaw_cli` has a policy entry here solely for Telegram HITL message formatting —
 * its approval is enforced by dedicated Worker endpoints, not the MCP pipeline.
 * Loop detection for container tools relies on OpenClaw's loopDetection config.
 */
export const DEFAULT_TOOL_POLICY: ToolPolicyConfig = {
	// Jira
	search_jira: { approvalMode: "allow", owaspCategory: "data-read" },
	get_jira_issue: { approvalMode: "allow", owaspCategory: "data-read" },
	create_jira_issue: { approvalMode: "ask", owaspCategory: "data-write" },
	transition_jira_issue: { approvalMode: "ask", owaspCategory: "data-write" },
	update_jira_issue: { approvalMode: "ask", owaspCategory: "data-write" },
	add_jira_comment: { approvalMode: "allow", owaspCategory: "data-write" },
	rank_jira_issue: { approvalMode: "allow", owaspCategory: "data-write" },
	get_jira_board: { approvalMode: "allow", owaspCategory: "data-read" },

	// Granola
	list_granola_meetings: { approvalMode: "allow", owaspCategory: "data-read" },
	get_granola_meeting: { approvalMode: "allow", owaspCategory: "data-read" },
	query_granola_meetings: { approvalMode: "allow", owaspCategory: "data-read" },

	// Brave Search
	brave_search: { approvalMode: "allow", owaspCategory: "web-search" },

	// Google Read
	google_gmail_list: { approvalMode: "allow", owaspCategory: "data-read" },
	google_calendar_events: { approvalMode: "allow", owaspCategory: "data-read" },
	google_calendar_list: { approvalMode: "allow", owaspCategory: "data-read" },
	google_drive_list: { approvalMode: "allow", owaspCategory: "data-read" },

	// Google Write
	send_email: { approvalMode: "ask", owaspCategory: "data-write" },
	create_calendar_event: { approvalMode: "ask", owaspCategory: "data-write" },

	// Google Docs
	google_docs_read: { approvalMode: "allow", owaspCategory: "data-read" },
	google_docs_create: { approvalMode: "ask", owaspCategory: "data-write" },
	google_docs_append: { approvalMode: "ask", owaspCategory: "data-write" },
	google_docs_update: { approvalMode: "ask", owaspCategory: "data-write-destructive" },

	// Telegram
	send_telegram_message: { approvalMode: "allow", owaspCategory: "notification" },

	// Code Container — conditional rules block destructive commands and credential file access
	delegate_code_task: {
		approvalMode: "ask",
		owaspCategory: "code-execution",
		conditionalRules: [
			// Destructive command patterns (Rampart)
			{ field: "command", pattern: "rm\\s+-rf\\s+/", action: "deny" },
			{ field: "command", pattern: "mkfs\\.", action: "deny" },
			{ field: "command", pattern: "dd\\s+if=", action: "deny" },
			{ field: "command", pattern: ":\\(\\)\\{\\s*:\\|:\\s*&\\s*\\};:", action: "deny" }, // fork bomb
			// Path traversal (Invariant #12)
			{ field: "command", pattern: "\\.\\./", action: "deny" },
			// Credential file access patterns (Rampart)
			{ field: "command", pattern: "\\.ssh/id_", action: "deny" },
			{ field: "command", pattern: "\\.aws/credentials", action: "deny" },
			{ field: "command", pattern: "\\.env\\b", action: "deny" },
		],
	},

	// Git — SSRF defense on repo: Zod schema rejects colons (^[a-zA-Z0-9_.\/-]+$),
	// so https:// URLs never reach policy. If schema is broadened to accept URLs,
	// add back: { field: "repo", pattern: "^https?://localhost", action: "deny" }
	git_push: {
		approvalMode: "ask",
		owaspCategory: "code-execution",
		conditionalRules: [{ field: "branch", pattern: "^(main|master|production)$", action: "deny" }],
	},

	// Browser — all 'allow' with SSRF conditional rules on URL-accepting tools.
	// browser_evaluate + browser_screenshot: auto-approved because results go through
	// the full MCP pipeline (Invariant #13 injection scanner + credential filter +
	// PII filter + trust-level delimiters + 512KB output cap). Both remain in
	// HIGH_RISK_TOOLS for heightened result scanning. Same risk profile as
	// browser_snapshot (already allow) — no new attack surface on the output path.
	browser_navigate: {
		approvalMode: "allow",
		owaspCategory: "web-browse",
		conditionalRules: [
			{ field: "url", pattern: "^https?://localhost", action: "deny" },
			{ field: "url", pattern: "^https?://127\\.", action: "deny" },
			{ field: "url", pattern: "^https?://10\\.", action: "deny" },
			{ field: "url", pattern: "^https?://192\\.168\\.", action: "deny" },
			{ field: "url", pattern: "^https?://172\\.(1[6-9]|2[0-9]|3[01])\\.", action: "deny" },
			{ field: "url", pattern: "^https?://169\\.254\\.", action: "deny" },
			{ field: "url", pattern: "metadata\\.google\\.internal", action: "deny" },
		],
	},
	browser_snapshot: {
		approvalMode: "allow",
		owaspCategory: "web-browse",
		conditionalRules: [
			{ field: "url", pattern: "^https?://localhost", action: "deny" },
			{ field: "url", pattern: "^https?://127\\.", action: "deny" },
			{ field: "url", pattern: "^https?://10\\.", action: "deny" },
			{ field: "url", pattern: "^https?://192\\.168\\.", action: "deny" },
			{ field: "url", pattern: "^https?://172\\.(1[6-9]|2[0-9]|3[01])\\.", action: "deny" },
			{ field: "url", pattern: "^https?://169\\.254\\.", action: "deny" },
			{ field: "url", pattern: "metadata\\.google\\.internal", action: "deny" },
		],
	},
	browser_click: {
		approvalMode: "allow",
		owaspCategory: "web-browse",
		conditionalRules: [
			{ field: "url", pattern: "^https?://localhost", action: "deny" },
			{ field: "url", pattern: "^https?://127\\.", action: "deny" },
			{ field: "url", pattern: "^https?://10\\.", action: "deny" },
			{ field: "url", pattern: "^https?://192\\.168\\.", action: "deny" },
			{ field: "url", pattern: "^https?://172\\.(1[6-9]|2[0-9]|3[01])\\.", action: "deny" },
			{ field: "url", pattern: "^https?://169\\.254\\.", action: "deny" },
			{ field: "url", pattern: "metadata\\.google\\.internal", action: "deny" },
		],
	},
	browser_fill: {
		approvalMode: "allow",
		owaspCategory: "web-browse",
		conditionalRules: [
			{ field: "url", pattern: "^https?://localhost", action: "deny" },
			{ field: "url", pattern: "^https?://127\\.", action: "deny" },
			{ field: "url", pattern: "^https?://10\\.", action: "deny" },
			{ field: "url", pattern: "^https?://192\\.168\\.", action: "deny" },
			{ field: "url", pattern: "^https?://172\\.(1[6-9]|2[0-9]|3[01])\\.", action: "deny" },
			{ field: "url", pattern: "^https?://169\\.254\\.", action: "deny" },
			{ field: "url", pattern: "metadata\\.google\\.internal", action: "deny" },
		],
	},
	browser_select: {
		approvalMode: "allow",
		owaspCategory: "web-browse",
		conditionalRules: [
			{ field: "url", pattern: "^https?://localhost", action: "deny" },
			{ field: "url", pattern: "^https?://127\\.", action: "deny" },
			{ field: "url", pattern: "^https?://10\\.", action: "deny" },
			{ field: "url", pattern: "^https?://192\\.168\\.", action: "deny" },
			{ field: "url", pattern: "^https?://172\\.(1[6-9]|2[0-9]|3[01])\\.", action: "deny" },
			{ field: "url", pattern: "^https?://169\\.254\\.", action: "deny" },
			{ field: "url", pattern: "metadata\\.google\\.internal", action: "deny" },
		],
	},
	browser_screenshot: {
		approvalMode: "allow",
		owaspCategory: "web-browse",
		conditionalRules: [
			{ field: "url", pattern: "^https?://localhost", action: "deny" },
			{ field: "url", pattern: "^https?://127\\.", action: "deny" },
			{ field: "url", pattern: "^https?://10\\.", action: "deny" },
			{ field: "url", pattern: "^https?://192\\.168\\.", action: "deny" },
			{ field: "url", pattern: "^https?://172\\.(1[6-9]|2[0-9]|3[01])\\.", action: "deny" },
			{ field: "url", pattern: "^https?://169\\.254\\.", action: "deny" },
			{ field: "url", pattern: "metadata\\.google\\.internal", action: "deny" },
		],
	},
	browser_evaluate: {
		approvalMode: "allow",
		owaspCategory: "web-browse",
		conditionalRules: [
			{ field: "url", pattern: "^https?://localhost", action: "deny" },
			{ field: "url", pattern: "^https?://127\\.", action: "deny" },
			{ field: "url", pattern: "^https?://10\\.", action: "deny" },
			{ field: "url", pattern: "^https?://192\\.168\\.", action: "deny" },
			{ field: "url", pattern: "^https?://172\\.(1[6-9]|2[0-9]|3[01])\\.", action: "deny" },
			{ field: "url", pattern: "^https?://169\\.254\\.", action: "deny" },
			{ field: "url", pattern: "metadata\\.google\\.internal", action: "deny" },
		],
	},

	// Batch Web Action — SSRF rules on stringified actions array (defense-in-depth;
	// underlying browser tools have their own SSRF validation too).
	batch_web_action: {
		approvalMode: "ask",
		owaspCategory: "web-browse",
		conditionalRules: [
			{ field: "actions", pattern: "localhost", action: "deny" },
			{ field: "actions", pattern: "127\\.", action: "deny" },
			{ field: "actions", pattern: "10\\.", action: "deny" },
			{ field: "actions", pattern: "192\\.168\\.", action: "deny" },
			{
				field: "actions",
				pattern: "172\\.(1[6-9]|2[0-9]|3[01])\\.",
				action: "deny",
			},
			{ field: "actions", pattern: "169\\.254\\.", action: "deny" },
			{ field: "actions", pattern: "metadata\\.google\\.internal", action: "deny" },
		],
	},

	// Memory
	mem_search: { approvalMode: "allow", owaspCategory: "data-read" },
	// mem_observe: "allow" despite data-write category — deliberate exception.
	// Diary writes are low-risk: content is credential+PII scrubbed before D1 persistence,
	// MEMORY.md composition adds a second LLM layer with structural delimiters, and the
	// MCP pipeline audits every call. HITL confirmation for every session diary would
	// make the reflection system unusable.
	mem_observe: { approvalMode: "allow", owaspCategory: "data-write" },

	// Workspace
	workspace_ls: { approvalMode: "allow", owaspCategory: "data-read" },

	// HITL Confirmation — classified "allow" because the HITL approval already happened via Telegram.
	// Deferred execution may trigger write-category tools, but only for previously approved actions.
	// The deferred path applies the full security pipeline (audit, credential filter, PII scrub, injection scan).
	check_confirmation: { approvalMode: "allow", owaspCategory: "data-read" },

	// Runtime introspection — read-only, no credentials
	get_runtime_info: { approvalMode: "allow", owaspCategory: "data-read" },
	get_current_datetime: { approvalMode: "allow", owaspCategory: "data-read" },

	// Action plan bundles — sends Telegram confirmation internally, but the plan proposal
	// itself is an external side effect (Telegram message). Using "allow" because the HITL
	// approval happens at the Telegram button level, not the MCP policy level. The tool's
	// own handler manages the confirmation flow.
	propose_action_plan: { approvalMode: "allow", owaspCategory: "data-write" },

	// Scheduling (4 tools — proactive agency)
	schedule_task: {
		approvalMode: "ask",
		owaspCategory: "data-write",
		conditionalRules: [{ field: "tools", pattern: "schedule_task", action: "deny" }],
	},
	cancel_scheduled_task: { approvalMode: "allow", owaspCategory: "data-write" },
	list_scheduled_tasks: { approvalMode: "allow", owaspCategory: "data-read" },
	set_proactive_mode: { approvalMode: "allow", owaspCategory: "data-write" },

	// Context7 Documentation (2 tools — external MCP, read-only)
	resolve_library_id: { approvalMode: "allow", owaspCategory: "data-read" },
	query_library_docs: { approvalMode: "allow", owaspCategory: "data-read" },

	// Container-local OpenClaw CLI tool — policy entry enables Telegram HITL formatting.
	// Approval is enforced by the Worker's /api/sandbox/openclaw/* endpoints, not the MCP pipeline.
	container_openclaw_cli: { approvalMode: "ask", owaspCategory: "code-execution" },

	// Container-local web crawl tool — policy entry enables Telegram HITL formatting.
	// Approval is enforced by the Worker's /api/sandbox/webcrawl/* endpoints, not the MCP pipeline.
	container_web_crawl: { approvalMode: "ask", owaspCategory: "web-browse" },

	// Board (5 tools — D1-backed Kanban board)
	list_board_tasks: { approvalMode: "allow", owaspCategory: "data-read" },
	create_board_task: { approvalMode: "ask", owaspCategory: "data-write" },
	update_board_task: { approvalMode: "ask", owaspCategory: "data-write" },
	move_board_task: { approvalMode: "allow", owaspCategory: "data-write" },
	complete_board_task: { approvalMode: "allow", owaspCategory: "data-write" },
};

/**
 * Evaluate tool policy — pure function.
 *
 * 1. Missing tool → 'deny' (fail-closed, default-deny)
 * 2. Check conditional rules (first match wins, deny always wins)
 * 3. Return entry.approvalMode
 */
export function evaluateToolPolicy(
	policy: ToolPolicyConfig,
	toolName: string,
	args: Record<string, unknown>,
): ToolApprovalMode {
	const entry = policy[toolName];
	if (!entry) {
		return "deny"; // Fail-closed: unknown tools are denied
	}

	// Base mode is deny → no conditional rule can override it
	if (entry.approvalMode === "deny") {
		return "deny";
	}

	// Check conditional rules
	if (entry.conditionalRules && entry.conditionalRules.length > 0) {
		const conditionalResult = evaluateConditionalRules(entry.conditionalRules, args);
		if (conditionalResult !== null) {
			// Conditional rules can only escalate (ask→deny), never de-escalate (ask→allow)
			if (conditionalResult === "allow" && entry.approvalMode === "ask") {
				return entry.approvalMode; // Ignore the de-escalation
			}
			return conditionalResult;
		}
	}

	return entry.approvalMode;
}

function evaluateConditionalRules(
	rules: readonly ConditionalRule[],
	args: Record<string, unknown>,
): ToolApprovalMode | null {
	for (const rule of rules) {
		const fieldValue = getNestedField(args, rule.field);
		if (fieldValue === undefined) continue;

		// Stringify non-primitive values (arrays, objects) so patterns can match
		// nested content (e.g., batch_web_action.actions containing URLs).
		const strValue = typeof fieldValue === "string" ? fieldValue : JSON.stringify(fieldValue);
		// ReDoS safety: reject patterns that are too long or contain nested quantifiers
		const issue = checkRegexSafety(rule.pattern);
		if (issue) {
			return "deny"; // Unsafe pattern — deny as precaution
		}
		try {
			const regex = new RegExp(rule.pattern, "i");
			if (regex.test(strValue)) {
				return rule.action;
			}
		} catch {
			// Invalid regex pattern — fail-closed, treat as deny
			return "deny";
		}
	}
	return null; // No rule matched
}

function getNestedField(obj: Record<string, unknown>, path: string): unknown {
	const parts = path.split(".");
	let current: unknown = obj;
	for (const part of parts) {
		if (current === null || current === undefined || typeof current !== "object") {
			return undefined;
		}
		current = (current as Record<string, unknown>)[part];
	}
	return current;
}

/**
 * Migration helper: build policy from existing requiresHitl flags.
 * Maps requiresHitl=true → 'ask', requiresHitl=false → 'allow'.
 */
export function buildDefaultPolicy(
	tools: ReadonlyArray<{ name: string; requiresHitl: boolean }>,
): ToolPolicyConfig {
	const policy: Record<string, ToolPolicyEntry> = {};
	for (const tool of tools) {
		policy[tool.name] = {
			approvalMode: tool.requiresHitl ? "ask" : "allow",
			owaspCategory: "uncategorized",
		};
	}
	return policy;
}
