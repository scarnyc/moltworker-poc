import { describe, expect, it } from "vitest";
import { BriefingSummarySchema } from "../../src/schemas/briefing-summary";
import { ComprehensiveUpdateSchema } from "../../src/schemas/comprehensive-update";
import briefingFixture from "../fixtures/briefing-summary-sample.json";
import invalidFixture from "../fixtures/comprehensive-update-invalid.json";
import validFixture from "../fixtures/comprehensive-update-valid.json";

describe("ComprehensiveUpdateSchema", () => {
	it("accepts valid comprehensive update output", () => {
		const result = ComprehensiveUpdateSchema.safeParse(validFixture);
		expect(result.success).toBe(true);
	});

	it("rejects missing required fields", () => {
		const result = ComprehensiveUpdateSchema.safeParse({});
		expect(result.success).toBe(false);
		if (!result.success) {
			expect(result.error.issues.length).toBeGreaterThan(0);
		}
	});

	it("rejects invalid email_summary entries", () => {
		const result = ComprehensiveUpdateSchema.safeParse({
			...validFixture,
			email_summary: [{ invalid: true }],
		});
		expect(result.success).toBe(false);
	});

	it("rejects invalid calendar_summary entries", () => {
		const result = ComprehensiveUpdateSchema.safeParse({
			...validFixture,
			calendar_summary: [{ missing_fields: true }],
		});
		expect(result.success).toBe(false);
	});

	it("rejects invalid jira_summary entries", () => {
		const result = ComprehensiveUpdateSchema.safeParse({
			...validFixture,
			jira_summary: "not an array",
		});
		expect(result.success).toBe(false);
	});

	it("validates all invalid fixture entries are rejected", () => {
		for (const [, value] of Object.entries(invalidFixture)) {
			const result = ComprehensiveUpdateSchema.safeParse(value);
			expect(result.success).toBe(false);
		}
	});

	it("enforces max length on briefing_text (10000 chars)", () => {
		const result = ComprehensiveUpdateSchema.safeParse({
			...validFixture,
			briefing_text: "x".repeat(10_001),
		});
		expect(result.success).toBe(false);
	});
});

describe("BriefingSummarySchema", () => {
	it("accepts valid briefing summary", () => {
		const result = BriefingSummarySchema.safeParse(briefingFixture);
		expect(result.success).toBe(true);
	});

	it("requires date field in YYYY-MM-DD format", () => {
		const result = BriefingSummarySchema.safeParse({
			...briefingFixture,
			date: "not-a-date",
		});
		expect(result.success).toBe(false);
	});

	it("requires non-empty sections array", () => {
		const result = BriefingSummarySchema.safeParse({
			...briefingFixture,
			sections: [],
		});
		expect(result.success).toBe(false);
	});

	it("rejects missing overall_summary", () => {
		const { overall_summary: _, ...rest } = briefingFixture;
		const result = BriefingSummarySchema.safeParse(rest);
		expect(result.success).toBe(false);
	});

	it("enforces max length on overall_summary (2000 chars)", () => {
		const result = BriefingSummarySchema.safeParse({
			...briefingFixture,
			overall_summary: "x".repeat(2_001),
		});
		expect(result.success).toBe(false);
	});

	it("allows empty action_items array", () => {
		const result = BriefingSummarySchema.safeParse({
			...briefingFixture,
			action_items: [],
		});
		expect(result.success).toBe(true);
	});
});
