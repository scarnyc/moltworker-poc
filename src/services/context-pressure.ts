/**
 * Context Pressure Service — tracks token usage per session and generates
 * system messages when context window pressure thresholds are crossed.
 *
 * Uses KV for lightweight per-session state with 2-hour TTL.
 * Non-fatal: all errors in checkContextPressure return null.
 */

import {
	CONTEXT_PRESSURE_CRITICAL,
	CONTEXT_PRESSURE_WARNING,
	CONTEXT_WINDOW_TOKENS,
} from "../session/types";

// ── Types ────────────────────────────────────────────────────────────

export interface PressureDeps {
	kvGet: (key: string) => Promise<string | null>;
	kvPut: (key: string, value: string, options?: { expirationTtl: number }) => Promise<void>;
}

export interface ContextUsage {
	maxPromptTokens: number;
	totalCompletionTokens: number;
	llmCallCount: number;
	pressureLevel: "normal" | "warning" | "critical";
	lastUpdatedAt: string;
}

// ── Constants ────────────────────────────────────────────────────────

const KV_TTL_SECONDS = 7200; // 2 hours

const WARNING_THRESHOLD = CONTEXT_PRESSURE_WARNING * CONTEXT_WINDOW_TOKENS; // 140,000
const CRITICAL_THRESHOLD = CONTEXT_PRESSURE_CRITICAL * CONTEXT_WINDOW_TOKENS; // 170,000

const WARNING_MESSAGE = `[CONTEXT PRESSURE: WARNING]
You have used approximately 70% of your context window. To avoid context exhaustion:
- Reduce parallel tool calls to 2-3 maximum
- Flush important observations to memory now (mem_observe)
- Summarize progress so far before continuing`;

const CRITICAL_MESSAGE = `[CONTEXT PRESSURE: CRITICAL]
You have used approximately 85% of your context window. You MUST:
1. Immediately write a progress summary using mem_observe
2. Complete your current sub-task and respond to the user
3. Do NOT start new tool call sequences
4. If the task is incomplete, tell the user what remains`;

// ── Helpers ──────────────────────────────────────────────────────────

function kvKey(sessionId: string): string {
	return `session:${sessionId}:context_usage`;
}

function computePressureLevel(maxPromptTokens: number): ContextUsage["pressureLevel"] {
	if (maxPromptTokens >= CRITICAL_THRESHOLD) return "critical";
	if (maxPromptTokens >= WARNING_THRESHOLD) return "warning";
	return "normal";
}

// ── Public API ───────────────────────────────────────────────────────

/**
 * Track token usage from an LLM call for a session.
 *
 * - `maxPromptTokens` uses Math.max (latest prompt_tokens ~ OC's current context size)
 * - `totalCompletionTokens` accumulates across calls
 * - `llmCallCount` increments by 1 each call
 * - Pressure level is recomputed on every write
 */
export async function trackTokenUsage(
	sessionId: string,
	usage: { prompt_tokens: number; completion_tokens: number },
	deps: PressureDeps,
): Promise<void> {
	try {
		const key = kvKey(sessionId);
		const raw = await deps.kvGet(key);

		let existing: ContextUsage | null = null;
		if (raw) {
			try {
				existing = JSON.parse(raw) as ContextUsage;
			} catch {
				console.warn(`[context-pressure] corrupted KV entry for session=${sessionId}, resetting`);
				existing = null;
			}
		}

		const maxPromptTokens = existing
			? Math.max(existing.maxPromptTokens, usage.prompt_tokens)
			: usage.prompt_tokens;

		const totalCompletionTokens = (existing?.totalCompletionTokens ?? 0) + usage.completion_tokens;
		const llmCallCount = (existing?.llmCallCount ?? 0) + 1;

		const entry: ContextUsage = {
			maxPromptTokens,
			totalCompletionTokens,
			llmCallCount,
			pressureLevel: computePressureLevel(maxPromptTokens),
			lastUpdatedAt: new Date().toISOString(),
		};

		await deps.kvPut(key, JSON.stringify(entry), { expirationTtl: KV_TTL_SECONDS });
	} catch (err) {
		// Non-fatal: token tracking is advisory, must not crash the LLM proxy
		console.warn(`[context-pressure] trackTokenUsage failed for session=${sessionId}:`, err instanceof Error ? err.message : err);
	}
}

/**
 * Check whether a session is under context pressure.
 *
 * Returns a system message string for warning/critical, or null for normal/missing.
 * Non-fatal: swallows all errors and returns null.
 */
export async function checkContextPressure(
	sessionId: string,
	deps: PressureDeps,
): Promise<string | null> {
	try {
		const raw = await deps.kvGet(kvKey(sessionId));
		if (!raw) return null;

		const entry = JSON.parse(raw) as ContextUsage;

		switch (entry.pressureLevel) {
			case "critical":
				return CRITICAL_MESSAGE;
			case "warning":
				return WARNING_MESSAGE;
			default:
				return null;
		}
	} catch (err) {
		// Non-fatal — context pressure is advisory
		console.warn(`[context-pressure] checkContextPressure failed for session=${sessionId}:`, err instanceof Error ? err.message : err);
		return null;
	}
}
