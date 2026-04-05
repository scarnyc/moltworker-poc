import { describe, expect, it, vi } from "vitest";
import {
	CONTEXT_ENRICHMENT_MAX_CHARS,
	buildContextEnrichment,
} from "../../src/handlers/context-enrichment";

// ---------------------------------------------------------------------------
// D1 mock factory — DI pattern (no vi.mock per CLAUDE.md)
// ---------------------------------------------------------------------------

interface MockQueryResults {
	boardTasks?: Array<{ id: string; title: string; column: string }>;
	scheduledTasks?: Array<{ id: string; summary: string; trigger_at: string; status: string }>;
	principles?: Array<{ title: string; content: string }>;
	/** If set, the corresponding query index throws this error */
	throwOnQuery?: { board?: Error; scheduled?: Error; principles?: Error };
}

function makeDb(opts: MockQueryResults = {}) {
	const boardRows = opts.boardTasks ?? [];
	const scheduledRows = opts.scheduledTasks ?? [];
	const principleRows = opts.principles ?? [];

	let callIndex = 0;
	const prepareImpl = vi.fn().mockImplementation(() => {
		const idx = callIndex++;
		return {
			bind: vi.fn().mockReturnValue({
				all: vi.fn().mockImplementation(() => {
					// Queries are called in order: board(0), scheduled(1), principles(2)
					if (idx === 0) {
						if (opts.throwOnQuery?.board) throw opts.throwOnQuery.board;
						return Promise.resolve({ results: boardRows });
					}
					if (idx === 1) {
						if (opts.throwOnQuery?.scheduled) throw opts.throwOnQuery.scheduled;
						return Promise.resolve({ results: scheduledRows });
					}
					if (opts.throwOnQuery?.principles) throw opts.throwOnQuery.principles;
					return Promise.resolve({ results: principleRows });
				}),
			}),
			// AuditLogger compat (fetchPrevHash)
			first: vi.fn().mockResolvedValue({ prev_hash: null }),
		};
	});

	return { prepare: prepareImpl } as unknown as D1Database;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("buildContextEnrichment", () => {
	it("returns formatted output when all 3 queries return data", async () => {
		const db = makeDb({
			boardTasks: [
				{ id: "bt-1", title: "Fix auth bug", column: "critical" },
				{ id: "bt-2", title: "Deploy v2", column: "high" },
			],
			scheduledTasks: [
				{
					id: "st-1",
					summary: "Weekly report",
					trigger_at: "2026-04-07T10:00:00Z",
					status: "approved",
				},
			],
			principles: [
				{ title: "Security first", content: "Always validate inputs" },
				{ title: "Test everything", content: "100% coverage" },
			],
		});

		const result = await buildContextEnrichment(db);

		expect(result).toContain("## Situational context");
		expect(result).toContain("Board (critical/high): Fix auth bug, Deploy v2");
		expect(result).toContain("Upcoming scheduled: Weekly report (due 2026-04-07)");
		expect(result).toContain("Active principles: Security first, Test everything");
	});

	it("omits board section when no board tasks exist", async () => {
		const db = makeDb({
			boardTasks: [],
			scheduledTasks: [
				{
					id: "st-1",
					summary: "Daily sync",
					trigger_at: "2026-04-06T09:00:00Z",
					status: "pending",
				},
			],
			principles: [],
		});

		const result = await buildContextEnrichment(db);

		expect(result).toContain("## Situational context");
		expect(result).toContain("Upcoming scheduled: Daily sync (due 2026-04-06)");
		expect(result).not.toContain("Board");
		expect(result).not.toContain("Active principles");
	});

	it("omits scheduled section when no scheduled tasks exist", async () => {
		const db = makeDb({
			boardTasks: [{ id: "bt-1", title: "Urgent fix", column: "critical" }],
			scheduledTasks: [],
			principles: [],
		});

		const result = await buildContextEnrichment(db);

		expect(result).toContain("Board (critical/high): Urgent fix");
		expect(result).not.toContain("Upcoming scheduled");
	});

	it("returns empty string when all queries return empty results", async () => {
		const db = makeDb({
			boardTasks: [],
			scheduledTasks: [],
			principles: [],
		});

		const result = await buildContextEnrichment(db);
		expect(result).toBe("");
	});

	it("returns empty string when all queries throw errors", async () => {
		const db = makeDb({
			throwOnQuery: {
				board: new Error("D1 board error"),
				scheduled: new Error("D1 scheduled error"),
				principles: new Error("D1 principles error"),
			},
		});

		const result = await buildContextEnrichment(db);
		expect(result).toBe("");
	});

	it("still returns other sections when one query throws", async () => {
		const db = makeDb({
			boardTasks: [{ id: "bt-1", title: "Important task", column: "high" }],
			throwOnQuery: {
				scheduled: new Error("D1 scheduled error"),
			},
			principles: [{ title: "Be concise", content: "Keep it short" }],
		});

		const result = await buildContextEnrichment(db);

		expect(result).toContain("## Situational context");
		expect(result).toContain("Board (critical/high): Important task");
		expect(result).toContain("Active principles: Be concise");
		expect(result).not.toContain("Upcoming scheduled");
	});

	it("caps output at CONTEXT_ENRICHMENT_MAX_CHARS", async () => {
		// Generate enough data to exceed the cap
		const longTasks = Array.from({ length: 10 }, (_, i) => ({
			id: `bt-${i}`,
			title: `Very important task number ${i} with a very long description that helps exceed the character limit`,
			column: i < 5 ? "critical" : "high",
		}));
		const longScheduled = Array.from({ length: 5 }, (_, i) => ({
			id: `st-${i}`,
			summary: `Scheduled task number ${i} with extremely verbose summary text to push the output over the character limit threshold`,
			trigger_at: `2026-04-${String(i + 7).padStart(2, "0")}T10:00:00Z`,
			status: "approved",
		}));
		const longPrinciples = Array.from({ length: 5 }, (_, i) => ({
			title: `Principle number ${i} with a rather lengthy title that contributes to exceeding the maximum allowed characters`,
			content: `Content for principle ${i}`,
		}));

		const db = makeDb({
			boardTasks: longTasks,
			scheduledTasks: longScheduled,
			principles: longPrinciples,
		});

		const result = await buildContextEnrichment(db);

		expect(result.length).toBeLessThanOrEqual(CONTEXT_ENRICHMENT_MAX_CHARS);
		expect(result).toMatch(/\.\.\.$/);
	});

	it("does not truncate when output is within limit", async () => {
		const db = makeDb({
			boardTasks: [{ id: "bt-1", title: "Short", column: "critical" }],
			scheduledTasks: [],
			principles: [],
		});

		const result = await buildContextEnrichment(db);

		expect(result.length).toBeLessThan(CONTEXT_ENRICHMENT_MAX_CHARS);
		expect(result).not.toMatch(/\.\.\.$/);
	});

	it("CONTEXT_ENRICHMENT_MAX_CHARS is 1500", () => {
		expect(CONTEXT_ENRICHMENT_MAX_CHARS).toBe(1500);
	});

	it("queries use parameterized bindings (no user input interpolation)", async () => {
		const prepareSpy = vi.fn().mockReturnValue({
			bind: vi.fn().mockReturnValue({
				all: vi.fn().mockResolvedValue({ results: [] }),
			}),
			first: vi.fn().mockResolvedValue({ prev_hash: null }),
		});
		const db = { prepare: prepareSpy } as unknown as D1Database;

		await buildContextEnrichment(db);

		// All 3 queries should use prepare() (parameterized) and bind()
		expect(prepareSpy).toHaveBeenCalledTimes(3);
		for (const call of prepareSpy.mock.results) {
			// Each prepared statement should have bind() called
			expect(call.value.bind).toHaveBeenCalled();
		}
	});

	it("formats trigger_at date as YYYY-MM-DD", async () => {
		const db = makeDb({
			scheduledTasks: [
				{
					id: "st-1",
					summary: "Task A",
					trigger_at: "2026-12-25T15:30:00.000Z",
					status: "approved",
				},
			],
		});

		const result = await buildContextEnrichment(db);
		expect(result).toContain("(due 2026-12-25)");
	});

	it("handles board query failure with other sections present", async () => {
		const db = makeDb({
			throwOnQuery: { board: new Error("table missing") },
			scheduledTasks: [
				{
					id: "st-1",
					summary: "Check status",
					trigger_at: "2026-04-10T08:00:00Z",
					status: "pending",
				},
			],
			principles: [],
		});

		const result = await buildContextEnrichment(db);

		expect(result).toContain("## Situational context");
		expect(result).toContain("Upcoming scheduled: Check status");
		expect(result).not.toContain("Board");
	});

	it("handles principles query failure with other sections present", async () => {
		const db = makeDb({
			boardTasks: [{ id: "bt-1", title: "Review PR", column: "high" }],
			scheduledTasks: [],
			throwOnQuery: { principles: new Error("no such table") },
		});

		const result = await buildContextEnrichment(db);

		expect(result).toContain("Board (critical/high): Review PR");
		expect(result).not.toContain("Active principles");
	});
});
