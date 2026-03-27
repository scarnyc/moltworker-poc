import { describe, expect, it } from "vitest";
import { formatContextForInjection } from "../../src/session/context-injection";
import { CONTEXT_MAX_CHARS, MAX_CONTEXT_TURNS } from "../../src/session/types";
import type { SessionTurn } from "../../src/session/types";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeTurn(
	overrides: Partial<SessionTurn> & { role: "user" | "assistant"; content: string },
): SessionTurn {
	return {
		session_id: "sess-test",
		turn_number: 1,
		created_at: "2026-03-25T10:00:00.000Z",
		...overrides,
	};
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("context injection constants", () => {
	it("CONTEXT_MAX_CHARS and MAX_CONTEXT_TURNS have expected values", () => {
		expect(CONTEXT_MAX_CHARS).toBe(32_000);
		expect(MAX_CONTEXT_TURNS).toBe(20);
	});
});

describe("formatContextForInjection", () => {
	it("returns empty string for empty turns array", () => {
		expect(formatContextForInjection([])).toBe("");
	});

	it("formats a single user turn with **User:** label", () => {
		const turns: SessionTurn[] = [makeTurn({ role: "user", content: "Hello there" })];
		const result = formatContextForInjection(turns);
		expect(result).toBe("**User:** Hello there");
	});

	it("formats a single assistant turn with **V:** label", () => {
		const turns: SessionTurn[] = [makeTurn({ role: "assistant", content: "Hi, how can I help?" })];
		const result = formatContextForInjection(turns);
		expect(result).toBe("**V:** Hi, how can I help?");
	});

	it("formats multiple turns as a conversation separated by double newlines", () => {
		const turns: SessionTurn[] = [
			makeTurn({ turn_number: 1, role: "user", content: "What is 2+2?" }),
			makeTurn({ turn_number: 2, role: "assistant", content: "It is 4." }),
		];
		const result = formatContextForInjection(turns);
		expect(result).toBe("**User:** What is 2+2?\n\n**V:** It is 4.");
	});

	it("sorts turns by turn_number ascending regardless of input order", () => {
		const turns: SessionTurn[] = [
			makeTurn({ turn_number: 2, role: "assistant", content: "Second" }),
			makeTurn({ turn_number: 1, role: "user", content: "First" }),
		];
		const result = formatContextForInjection(turns);
		expect(result.indexOf("First")).toBeLessThan(result.indexOf("Second"));
	});

	it("truncates oldest turns when output exceeds maxChars, inserting omission header", () => {
		// Build many turns that together exceed a small budget
		const turns: SessionTurn[] = [];
		for (let i = 1; i <= 8; i++) {
			turns.push(
				makeTurn({
					turn_number: i,
					role: "user",
					content: `Message number ${i} with some extra padding to fill chars`,
				}),
			);
		}

		// Use a tight budget: ~200 chars forces truncation
		const result = formatContextForInjection(turns, 200);

		expect(result).toContain("[earlier context omitted —");
		// The most recent turns must always appear
		expect(result).toContain("Message number 8");
	});

	it("keeps at least 2 messages even when still over budget", () => {
		// Each message is ~80 chars; budget of 100 is less than 2 messages
		const turns: SessionTurn[] = [
			makeTurn({ turn_number: 1, role: "user", content: "A".repeat(60) }),
			makeTurn({ turn_number: 2, role: "assistant", content: "B".repeat(60) }),
			makeTurn({ turn_number: 3, role: "user", content: "C".repeat(60) }),
		];

		// Budget too small to fit even 2 turns cleanly; must not infinite-loop
		const result = formatContextForInjection(turns, 50);
		// Result must be non-empty and must terminate
		expect(result.length).toBeGreaterThan(0);
	});

	it("appends [truncated] when even the minimal result exceeds maxChars", () => {
		const turns: SessionTurn[] = [
			makeTurn({ turn_number: 1, role: "user", content: "A".repeat(60) }),
			makeTurn({ turn_number: 2, role: "assistant", content: "B".repeat(60) }),
		];

		const result = formatContextForInjection(turns, 50);
		expect(result).toContain("[truncated]");
	});

	it("strips OpenAI API key credentials from user content (Invariant #1)", () => {
		// Pattern requires 32+ alphanumeric chars after "sk-"
		const secret = "sk-abc123def456ghi789jkl012mno345pqr";
		const turns: SessionTurn[] = [
			makeTurn({
				role: "user",
				content: `Please use this key: ${secret} to call the API`,
			}),
		];

		const result = formatContextForInjection(turns);
		expect(result).not.toContain(secret);
		expect(result).toContain("[REDACTED]");
	});

	it("strips PII (SSN) from assistant content (Invariant #10)", () => {
		const ssn = "123-45-6789";
		const turns: SessionTurn[] = [
			makeTurn({
				role: "assistant",
				content: `The SSN on file is ${ssn}.`,
			}),
		];

		const result = formatContextForInjection(turns);
		expect(result).not.toContain(ssn);
		expect(result).toContain("[PII_REDACTED]");
	});

	it("applies credential filtering before PII scrubbing on the same turn", () => {
		// Pattern requires 32+ alphanumeric chars after "sk-"
		const secret = "sk-abc123def456ghi789jkl012mno345pqr";
		const ssn = "123-45-6789";
		const turns: SessionTurn[] = [
			makeTurn({
				role: "user",
				content: `Key: ${secret}, SSN: ${ssn}`,
			}),
		];

		const result = formatContextForInjection(turns);
		expect(result).not.toContain(secret);
		expect(result).not.toContain(ssn);
	});

	it("preserves clean content without modification", () => {
		const cleanContent = "Please schedule a meeting for tomorrow at 3pm.";
		const turns: SessionTurn[] = [makeTurn({ role: "user", content: cleanContent })];
		const result = formatContextForInjection(turns);
		expect(result).toContain(cleanContent);
	});

	it("uses CONTEXT_MAX_CHARS as default maxChars when not supplied", () => {
		// Enough short turns that they'd fit in CONTEXT_MAX_CHARS — all should appear
		const turns: SessionTurn[] = [
			makeTurn({ turn_number: 1, role: "user", content: "Short message one" }),
			makeTurn({ turn_number: 2, role: "assistant", content: "Short reply two" }),
		];

		const result = formatContextForInjection(turns);
		expect(result).toContain("Short message one");
		expect(result).toContain("Short reply two");
		expect(result).not.toContain("[earlier context omitted");
	});
});
