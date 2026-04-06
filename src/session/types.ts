// src/session/types.ts
// Shared types for session continuity — used by SessionDO, context injection, and delegation handlers.

export interface SessionTurn {
	readonly session_id: string;
	readonly turn_number: number;
	readonly role: "user" | "assistant";
	readonly content: string;
	readonly message_id?: number;
	readonly token_estimate?: number;
	readonly created_at: string;
}

/** DM idle reset: 240 minutes (OC community default for DM sessions) */
export const SESSION_IDLE_MS = 240 * 60 * 1000;

/** Summary alarm: 30 minutes of silence triggers deferred summarization */
export const SUMMARY_ALARM_MS = 30 * 60 * 1000;

/** Max chars for injected context (~8000 tokens at ~4 chars/token) */
export const CONTEXT_MAX_CHARS = 32_000;

/** Max recent turns to consider for injection */
export const MAX_CONTEXT_TURNS = 20;

/** Context pressure thresholds (fraction of 200K context window) */
export const CONTEXT_PRESSURE_WARNING = 0.7;
export const CONTEXT_PRESSURE_CRITICAL = 0.85;
export const CONTEXT_WINDOW_TOKENS = 200_000;

/** Summarization threshold in characters (~4K tokens at ~4 chars/token) */
export const SUMMARIZE_THRESHOLD_CHARS = 16_000;
export const SUMMARIZE_MAX_OUTPUT_CHARS = 4_000;

/** Per-session tool call budgets for write tools. No entry = unlimited. Frozen at startup (Invariant #6). */
export const DEFAULT_TOOL_BUDGETS: Readonly<Record<string, number>> = Object.freeze({
	create_jira_issue: 5,
	transition_jira_issue: 10,
	update_jira_issue: 10,
	rank_jira_issue: 15,
	add_jira_comment: 15,
	send_email: 3,
	create_calendar_event: 3,
	send_telegram_message: 10,
	git_push: 2,
	delegate_code_task: 3,
	batch_web_action: 3,
	propose_action_plan: 5,
	schedule_task: 5,
	create_board_task: 10,
	update_board_task: 15,
	move_board_task: 20,
	complete_board_task: 20,
	google_docs_create: 5,
	google_docs_append: 10,
	google_docs_update: 5,
	set_proactive_mode: 5,
});

/** Max active scheduled tasks across all sessions (global cap). */
export const MAX_SCHEDULED_TASKS = 10;

/** Max days into the future an agent can schedule a task. */
export const SCHEDULE_HORIZON_DAYS = 7;

/** Write-tier tool budget for scheduled (non-interactive) sessions. */
export const SCHEDULED_SESSION_WRITE_BUDGET = 2;

/** Total tool call cap for scheduled sessions. */
export const SCHEDULED_SESSION_TOOL_CAP = 15;
