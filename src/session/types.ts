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
