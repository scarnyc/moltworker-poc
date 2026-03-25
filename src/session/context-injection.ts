/**
 * Context injection utility (session continuity).
 *
 * Formats recent conversation turns for injection into the agent prompt.
 * Applies Invariant #1 (credential filtering) and Invariant #10 (PII scrubbing)
 * on all content before returning the formatted string.
 */

import { filterCredentials } from "../security/credential-filter";
import { scrubPii } from "../security/pii-filter";
import { CONTEXT_MAX_CHARS } from "./types";
import type { SessionTurn } from "./types";

/**
 * Format a list of session turns into an injection-ready context string.
 *
 * - Sorts turns by turn_number ascending (user before assistant on same turn).
 * - Applies credential filtering then PII scrubbing to every message.
 * - Slides a window over the oldest messages until the result fits within
 *   `maxChars`, prefixing with `[earlier context omitted — N messages]`.
 * - If even 2 messages still exceed `maxChars`, hard-truncates with `[truncated]`.
 *
 * @param turns    Readonly array of session turns.
 * @param maxChars Maximum characters for the formatted output (default: CONTEXT_MAX_CHARS).
 * @returns        Formatted context string, or `""` for empty input.
 */
export function formatContextForInjection(
	turns: readonly SessionTurn[],
	maxChars: number = CONTEXT_MAX_CHARS,
): string {
	if (turns.length === 0) return "";

	// Sort by turn_number; within the same turn_number put user before assistant.
	const sorted = [...turns].sort((a, b) => {
		if (a.turn_number !== b.turn_number) return a.turn_number - b.turn_number;
		return a.role === "user" ? -1 : 1;
	});

	// Apply security filters and build formatted lines.
	const formatted = sorted.map((t) => {
		const label = t.role === "user" ? "**User:**" : "**V:**";
		const cleaned = scrubPii(filterCredentials(t.content));
		return `${label} ${cleaned}`;
	});

	// Try to fit everything first.
	let result = formatted.join("\n\n");
	let truncatedCount = 0;

	// Slide oldest messages out until we fit within budget, keeping at least 2.
	while (result.length > maxChars && formatted.length - truncatedCount > 2) {
		truncatedCount++;
		const remaining = formatted.slice(truncatedCount);
		const header = `[earlier context omitted — ${truncatedCount} messages]\n\n`;
		result = header + remaining.join("\n\n");
	}

	// Hard-truncate if still over budget after the sliding window.
	if (result.length > maxChars) {
		result = result.slice(0, maxChars) + "\n\n[truncated]";
	}

	return result;
}
