import { describe, expect, it } from "vitest";
import { scrubPii } from "../../src/security/pii-filter";

describe("PII Filter", () => {
	// Existing pattern tests
	describe("SSN redaction", () => {
		it("redacts SSN with dashes", () => {
			expect(scrubPii("SSN: 123-45-6789")).toBe("SSN: [PII_REDACTED]");
		});
		it("redacts SSN with spaces", () => {
			expect(scrubPii("SSN: 123 45 6789")).toBe("SSN: [PII_REDACTED]");
		});
	});

	describe("US phone redaction", () => {
		it("redacts (xxx) xxx-xxxx format", () => {
			expect(scrubPii("Call (212) 555-1234")).toBe("Call [PII_REDACTED]");
		});
		it("redacts +1 format", () => {
			expect(scrubPii("Call +1-212-555-1234")).toBe("Call [PII_REDACTED]");
		});
	});

	describe("credit card redaction", () => {
		it("redacts card with dashes", () => {
			expect(scrubPii("Card: 4111-1111-1111-1111")).toBe("Card: [PII_REDACTED]");
		});
	});

	// New pattern tests
	describe("international phone redaction", () => {
		it("redacts UK phone (+44)", () => {
			expect(scrubPii("Phone: +44 20 7946 0958")).toBe("Phone: [PII_REDACTED]");
		});
		it("redacts German phone (+49)", () => {
			expect(scrubPii("Phone: +49-30-12345678")).toBe("Phone: [PII_REDACTED]");
		});
		it("redacts French phone (+33)", () => {
			expect(scrubPii("Phone: +33.1.23.45.67.89")).toBe("Phone: [PII_REDACTED]");
		});
	});

	describe("IBAN redaction", () => {
		it("redacts GB IBAN", () => {
			expect(scrubPii("IBAN: GB29 NWBK 6016 1331 9268 19")).toContain("[PII_REDACTED]");
		});
		it("redacts DE IBAN", () => {
			expect(scrubPii("IBAN: DE89 3704 0044 0532 0130 00")).toContain("[PII_REDACTED]");
		});
	});

	describe("DOB redaction", () => {
		it("redacts 'DOB: MM/DD/YYYY'", () => {
			expect(scrubPii("DOB: 01/15/1990")).toBe("[PII_REDACTED]");
		});
		it("redacts 'date of birth: YYYY-MM-DD'", () => {
			expect(scrubPii("date of birth: 1990-01-15")).toBe("[PII_REDACTED]");
		});
	});

	describe("SSN backreference — mixed separator avoidance", () => {
		it("does NOT redact mixed dash-and-space (123-45 6789)", () => {
			expect(scrubPii("123-45 6789")).toBe("123-45 6789");
		});
		it("does NOT redact date-like string (2024-01-15)", () => {
			expect(scrubPii("2024-01-15")).toBe("2024-01-15");
		});
	});

	describe("false positive avoidance", () => {
		it("does NOT redact JIRA issue keys", () => {
			expect(scrubPii("DAO-123")).toBe("DAO-123");
		});
		it("does NOT redact UUIDs", () => {
			const uuid = "550e8400-e29b-41d4-a716-446655440000";
			expect(scrubPii(uuid)).toBe(uuid);
		});
		it("does NOT redact short numbers", () => {
			expect(scrubPii("Meeting room 42")).toBe("Meeting room 42");
		});
		it("does NOT redact R2 keys", () => {
			expect(scrubPii("moltworker-workspace/memory/context/dev-patterns.md")).toBe(
				"moltworker-workspace/memory/context/dev-patterns.md",
			);
		});
	});
});
