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
