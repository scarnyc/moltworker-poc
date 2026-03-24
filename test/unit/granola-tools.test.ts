import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	getGranolaMeeting,
	listGranolaMeetings,
	queryGranolaMeetings,
} from "../../src/tools/granola";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

const mockEnv = {
	GRANOLA_API_KEY: "grnl-test-key-123",
};

function okResponse(body: unknown) {
	return { ok: true, status: 200, text: async () => JSON.stringify(body) };
}

function errorResponse(status: number, statusText: string, body = "") {
	return { ok: false, status, statusText, text: async () => body };
}

function htmlResponse(body: string) {
	return { ok: true, status: 200, text: async () => body };
}

describe("Granola Tools", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	describe("listGranolaMeetings", () => {
		it("calls /v1/notes with correct auth header", async () => {
			mockFetch.mockResolvedValueOnce(okResponse({ notes: [], hasMore: false, cursor: null }));

			await listGranolaMeetings({}, mockEnv);

			expect(mockFetch).toHaveBeenCalledWith(
				expect.stringContaining("public-api.granola.ai/v1/notes"),
				expect.objectContaining({
					headers: expect.objectContaining({
						Authorization: "Bearer grnl-test-key-123",
					}),
				}),
			);
		});

		it("defaults page_size to 10", async () => {
			mockFetch.mockResolvedValueOnce(okResponse({ notes: [], hasMore: false, cursor: null }));

			await listGranolaMeetings({}, mockEnv);

			const url = mockFetch.mock.calls[0]?.[0] as string;
			expect(url).toContain("page_size=10");
		});

		it("passes custom page_size", async () => {
			mockFetch.mockResolvedValueOnce(okResponse({ notes: [], hasMore: false, cursor: null }));

			await listGranolaMeetings({ page_size: 25 }, mockEnv);

			const url = mockFetch.mock.calls[0]?.[0] as string;
			expect(url).toContain("page_size=25");
		});

		it("clamps page_size to max 30", async () => {
			await expect(listGranolaMeetings({ page_size: 50 }, mockEnv)).rejects.toThrow();
		});

		it("rejects page_size below 1", async () => {
			await expect(listGranolaMeetings({ page_size: 0 }, mockEnv)).rejects.toThrow();
		});

		it("passes cursor param", async () => {
			mockFetch.mockResolvedValueOnce(okResponse({ notes: [], hasMore: false, cursor: null }));

			await listGranolaMeetings({ cursor: "abc123" }, mockEnv);

			const url = mockFetch.mock.calls[0]?.[0] as string;
			expect(url).toContain("cursor=abc123");
		});

		it("passes created_after and created_before as ISO params", async () => {
			mockFetch.mockResolvedValueOnce(okResponse({ notes: [], hasMore: false, cursor: null }));

			await listGranolaMeetings(
				{ created_after: "2026-03-19T00:00:00Z", created_before: "2026-03-20T00:00:00Z" },
				mockEnv,
			);

			const url = mockFetch.mock.calls[0]?.[0] as string;
			expect(url).toContain("created_after=2026-03-19T00%3A00%3A00.000Z");
			expect(url).toContain("created_before=2026-03-20T00%3A00%3A00.000Z");
		});

		it("rejects non-ISO datetime strings for created_after", async () => {
			await expect(listGranolaMeetings({ created_after: "not-a-date" }, mockEnv)).rejects.toThrow();
		});

		it("rejects non-ISO datetime strings for created_before", async () => {
			await expect(
				listGranolaMeetings({ created_before: "03/20/2026" }, mockEnv),
			).rejects.toThrow();
		});

		it("returns notes, cursor, and hasMore in content", async () => {
			mockFetch.mockResolvedValueOnce(
				okResponse({
					notes: [{ id: "n1", title: "Standup" }],
					hasMore: true, cursor: "next123",
				}),
			);

			const result = await listGranolaMeetings({}, mockEnv);
			const parsed = JSON.parse(result.content);
			expect(parsed.notes).toHaveLength(1);
			expect(parsed.cursor).toBe("next123");
			expect(parsed.hasMore).toBe(true);
		});

		it("handles 429 rate limiting with descriptive error", async () => {
			mockFetch.mockResolvedValueOnce(errorResponse(429, "Too Many Requests"));

			await expect(listGranolaMeetings({}, mockEnv)).rejects.toThrow(/rate limit/i);
		});

		it("throws on generic API error without leaking credentials", async () => {
			mockFetch.mockResolvedValueOnce(errorResponse(403, "Forbidden"));

			await expect(listGranolaMeetings({}, mockEnv)).rejects.toThrow(
				"Granola API error: 403 Forbidden",
			);
			try {
				await listGranolaMeetings({}, mockEnv);
			} catch (e) {
				expect(String(e)).not.toContain("grnl-test-key");
			}
		});
	});

	describe("getGranolaMeeting", () => {
		it("calls /v1/notes/{id} with include=transcript by default", async () => {
			mockFetch.mockResolvedValueOnce(
				okResponse({ id: "n1", title: "Standup", transcript: "..." }),
			);

			await getGranolaMeeting({ id: "n1" }, mockEnv);

			const url = mockFetch.mock.calls[0]?.[0] as string;
			expect(url).toContain("/v1/notes/n1");
			expect(url).toContain("include=transcript");
		});

		it("omits transcript include when include_transcript is false", async () => {
			mockFetch.mockResolvedValueOnce(okResponse({ id: "n1", title: "Standup" }));

			await getGranolaMeeting({ id: "n1", include_transcript: false }, mockEnv);

			const url = mockFetch.mock.calls[0]?.[0] as string;
			expect(url).toContain("/v1/notes/n1");
			expect(url).not.toContain("include=transcript");
		});

		it("returns note data in content field", async () => {
			mockFetch.mockResolvedValueOnce(
				okResponse({ id: "n1", title: "Standup", transcript: "Hello world" }),
			);

			const result = await getGranolaMeeting({ id: "n1" }, mockEnv);
			const parsed = JSON.parse(result.content);
			expect(parsed.id).toBe("n1");
			expect(parsed.transcript).toBe("Hello world");
		});

		it("validates ID is non-empty", async () => {
			await expect(getGranolaMeeting({ id: "" }, mockEnv)).rejects.toThrow();
		});

		it("rejects path traversal in ID (../)", async () => {
			await expect(getGranolaMeeting({ id: "../../../admin" }, mockEnv)).rejects.toThrow(
				/alphanumeric/,
			);
		});

		it("rejects query string injection in ID (?)", async () => {
			await expect(getGranolaMeeting({ id: "n1?injected=true" }, mockEnv)).rejects.toThrow(
				/alphanumeric/,
			);
		});

		it("rejects slash in ID", async () => {
			await expect(getGranolaMeeting({ id: "abc/def" }, mockEnv)).rejects.toThrow(/alphanumeric/);
		});

		it("rejects hash in ID", async () => {
			await expect(getGranolaMeeting({ id: "abc#section" }, mockEnv)).rejects.toThrow(
				/alphanumeric/,
			);
		});

		it("handles 404 with descriptive error", async () => {
			mockFetch.mockResolvedValueOnce(errorResponse(404, "Not Found"));

			await expect(getGranolaMeeting({ id: "bad-id" }, mockEnv)).rejects.toThrow(
				"Granola API error: 404 Not Found",
			);
		});

		it("handles 429 rate limiting", async () => {
			mockFetch.mockResolvedValueOnce(errorResponse(429, "Too Many Requests"));

			await expect(getGranolaMeeting({ id: "n1" }, mockEnv)).rejects.toThrow(/rate limit/i);
		});

		it("does not leak credentials in error messages", async () => {
			mockFetch.mockResolvedValueOnce(errorResponse(500, "Internal Server Error"));

			try {
				await getGranolaMeeting({ id: "n1" }, mockEnv);
			} catch (e) {
				expect(String(e)).not.toContain("grnl-test-key");
			}
		});
	});

	describe("queryGranolaMeetings", () => {
		it("rejects query shorter than 2 characters", async () => {
			await expect(queryGranolaMeetings({ query: "a" }, mockEnv)).rejects.toThrow();
		});

		it("fetches first page of notes and filters by title match", async () => {
			mockFetch.mockResolvedValueOnce(
				okResponse({
					notes: [
						{ id: "n1", title: "Sprint Planning" },
						{ id: "n2", title: "Standup" },
					],
					hasMore: false, cursor: null,
				}),
			);

			const result = await queryGranolaMeetings({ query: "sprint" }, mockEnv);
			const parsed = JSON.parse(result.content);
			expect(parsed.matches).toHaveLength(1);
			expect(parsed.matches[0].id).toBe("n1");
		});

		it("matches case-insensitively on title", async () => {
			mockFetch.mockResolvedValueOnce(
				okResponse({
					notes: [{ id: "n1", title: "SPRINT Planning" }],
					hasMore: false, cursor: null,
				}),
			);

			const result = await queryGranolaMeetings({ query: "sprint" }, mockEnv);
			const parsed = JSON.parse(result.content);
			expect(parsed.matches).toHaveLength(1);
		});

		it("does not match on transcript (list endpoint does not return transcripts)", async () => {
			mockFetch.mockResolvedValueOnce(
				okResponse({
					notes: [{ id: "n1", title: "Meeting" }],
					hasMore: false, cursor: null,
				}),
			);

			const result = await queryGranolaMeetings({ query: "velocity" }, mockEnv);
			const parsed = JSON.parse(result.content);
			expect(parsed.matches).toHaveLength(0);
		});

		it("paginates up to 3 pages", async () => {
			mockFetch.mockResolvedValueOnce(
				okResponse({ notes: [{ id: "n1", title: "Other" }], hasMore: true, cursor: "cursor1" }),
			);
			mockFetch.mockResolvedValueOnce(
				okResponse({ notes: [{ id: "n2", title: "Other" }], hasMore: true, cursor: "cursor2" }),
			);
			mockFetch.mockResolvedValueOnce(
				okResponse({ notes: [{ id: "n3", title: "Target Meeting" }], hasMore: true, cursor: "cursor3" }),
			);

			const result = await queryGranolaMeetings({ query: "Target" }, mockEnv);
			const parsed = JSON.parse(result.content);
			expect(parsed.matches).toHaveLength(1);
			expect(parsed.pages_searched).toBe(3);
			expect(parsed.total_scanned).toBe(3);
			expect(mockFetch).toHaveBeenCalledTimes(3);
		});

		it("stops at 3 pages even if more cursors exist", async () => {
			for (let i = 0; i < 3; i++) {
				mockFetch.mockResolvedValueOnce(
					okResponse({
						notes: [{ id: `n${i}`, title: "Other" }],
						hasMore: true, cursor: `cursor${i + 1}`,
					}),
				);
			}

			const result = await queryGranolaMeetings({ query: "nonexistent" }, mockEnv);
			const parsed = JSON.parse(result.content);
			expect(parsed.pages_searched).toBe(3);
			expect(mockFetch).toHaveBeenCalledTimes(3);
		});

		it("respects limit on returned matches", async () => {
			const notes = Array.from({ length: 20 }, (_, i) => ({
				id: `n${i}`,
				title: `Sprint ${i}`,
			}));
			mockFetch.mockResolvedValueOnce(okResponse({ notes, hasMore: false, cursor: null }));

			const result = await queryGranolaMeetings({ query: "Sprint", page_size: 5 }, mockEnv);
			const parsed = JSON.parse(result.content);
			expect(parsed.matches).toHaveLength(5);
		});

		it("defaults limit to 10", async () => {
			const notes = Array.from({ length: 20 }, (_, i) => ({
				id: `n${i}`,
				title: `Sprint ${i}`,
			}));
			mockFetch.mockResolvedValueOnce(okResponse({ notes, hasMore: false, cursor: null }));

			const result = await queryGranolaMeetings({ query: "Sprint" }, mockEnv);
			const parsed = JSON.parse(result.content);
			expect(parsed.matches).toHaveLength(10);
		});

		it("clamps page_size to max 30", async () => {
			await expect(queryGranolaMeetings({ query: "test", page_size: 50 }, mockEnv)).rejects.toThrow();
		});

		it("includes metadata in response", async () => {
			mockFetch.mockResolvedValueOnce(
				okResponse({ notes: [{ id: "n1", title: "Sprint" }], hasMore: false, cursor: null }),
			);

			const result = await queryGranolaMeetings({ query: "Sprint" }, mockEnv);
			const parsed = JSON.parse(result.content);
			expect(parsed).toHaveProperty("pages_searched");
			expect(parsed).toHaveProperty("total_scanned");
			expect(parsed).toHaveProperty("matches");
		});

		it("passes date filters to API", async () => {
			mockFetch.mockResolvedValueOnce(okResponse({ notes: [], hasMore: false, cursor: null }));

			await queryGranolaMeetings(
				{
					query: "sprint",
					created_after: "2026-03-19T00:00:00Z",
					created_before: "2026-03-20T00:00:00Z",
				},
				mockEnv,
			);

			const url = mockFetch.mock.calls[0]?.[0] as string;
			expect(url).toContain("created_after=2026-03-19T00%3A00%3A00.000Z");
			expect(url).toContain("created_before=2026-03-20T00%3A00%3A00.000Z");
		});

		it("rejects non-ISO datetime strings for date filters", async () => {
			await expect(
				queryGranolaMeetings({ query: "test", created_after: "yesterday" }, mockEnv),
			).rejects.toThrow();
		});

		it("fails entire operation on 429 mid-pagination (no partial results)", async () => {
			mockFetch.mockResolvedValueOnce(
				okResponse({ notes: [{ id: "n1", title: "Sprint 1" }], hasMore: true, cursor: "cursor1" }),
			);
			mockFetch.mockResolvedValueOnce(errorResponse(429, "Too Many Requests"));

			await expect(queryGranolaMeetings({ query: "Sprint" }, mockEnv)).rejects.toThrow(
				/rate limit/i,
			);
		});

		it("stops early when hasMore is false", async () => {
			mockFetch.mockResolvedValueOnce(
				okResponse({ notes: [{ id: "n1", title: "Sprint" }], hasMore: false, cursor: null }),
			);

			const result = await queryGranolaMeetings({ query: "Sprint" }, mockEnv);
			const parsed = JSON.parse(result.content);
			expect(parsed.pages_searched).toBe(1);
			expect(mockFetch).toHaveBeenCalledTimes(1);
		});

		it("does not leak credentials in error messages", async () => {
			mockFetch.mockResolvedValueOnce(errorResponse(500, "Internal Server Error"));

			try {
				await queryGranolaMeetings({ query: "test" }, mockEnv);
			} catch (e) {
				expect(String(e)).not.toContain("grnl-test-key");
			}
		});
	});

	describe("input validation flexibility", () => {
		it("accepts date with timezone offset", async () => {
			mockFetch.mockResolvedValueOnce(okResponse({ notes: [], hasMore: false, cursor: null }));
			await listGranolaMeetings({ created_after: "2026-03-24T00:00:00-04:00" }, mockEnv);
			expect(mockFetch).toHaveBeenCalledTimes(1);
		});

		it("accepts date with explicit UTC offset", async () => {
			mockFetch.mockResolvedValueOnce(okResponse({ notes: [], hasMore: false, cursor: null }));
			await listGranolaMeetings({ created_after: "2026-03-24T00:00:00+00:00" }, mockEnv);
			expect(mockFetch).toHaveBeenCalledTimes(1);
		});

		it("normalizes timezone offset dates to UTC Z in API URL", async () => {
			mockFetch.mockResolvedValueOnce(okResponse({ notes: [], hasMore: false, cursor: null }));
			await listGranolaMeetings({ created_after: "2026-03-24T00:00:00-04:00" }, mockEnv);
			const url = mockFetch.mock.calls[0]?.[0] as string;
			// -04:00 should be normalized to UTC (04:00:00Z)
			expect(url).toContain("created_after=2026-03-24T04%3A00%3A00.000Z");
		});

		it("coerces string page_size to number", async () => {
			mockFetch.mockResolvedValueOnce(okResponse({ notes: [], hasMore: false, cursor: null }));
			// Pass "10" as string — should coerce to 10
			await listGranolaMeetings({ page_size: "10" as unknown as number }, mockEnv);
			const url = mockFetch.mock.calls[0]?.[0] as string;
			expect(url).toContain("page_size=10");
		});

		it("rejects non-numeric string page_size", async () => {
			await expect(
				listGranolaMeetings({ page_size: "abc" as unknown as number }, mockEnv),
			).rejects.toThrow();
		});

		it("rejects date-only string without time component", async () => {
			await expect(listGranolaMeetings({ created_after: "2026-03-24" }, mockEnv)).rejects.toThrow();
		});
	});

	describe("error diagnostics", () => {
		it("includes response body excerpt for 403", async () => {
			mockFetch.mockResolvedValueOnce(
				errorResponse(
					403,
					"Forbidden",
					'{"error":"invalid_api_key","message":"The API key provided is not valid"}',
				),
			);
			await expect(listGranolaMeetings({}, mockEnv)).rejects.toThrow(/403 Forbidden/);

			mockFetch.mockResolvedValueOnce(
				errorResponse(
					403,
					"Forbidden",
					'{"error":"invalid_api_key","message":"The API key provided is not valid"}',
				),
			);
			await expect(listGranolaMeetings({}, mockEnv)).rejects.toThrow(/invalid_api_key/);
		});

		it("includes response body excerpt for 500", async () => {
			mockFetch.mockResolvedValueOnce(
				errorResponse(500, "Internal Server Error", '{"error":"internal"}'),
			);
			await expect(getGranolaMeeting({ id: "n1" }, mockEnv)).rejects.toThrow(
				/500 Internal Server Error/,
			);

			mockFetch.mockResolvedValueOnce(
				errorResponse(500, "Internal Server Error", '{"error":"internal"}'),
			);
			await expect(getGranolaMeeting({ id: "n1" }, mockEnv)).rejects.toThrow(/internal/);
		});

		it("truncates long response bodies to 200 chars", async () => {
			mockFetch.mockResolvedValueOnce(errorResponse(500, "Internal Server Error", "x".repeat(500)));

			try {
				await listGranolaMeetings({}, mockEnv);
				expect.unreachable("should have thrown");
			} catch (e) {
				const msg = String(e);
				expect(msg).not.toContain("x".repeat(500));
				expect(msg.length).toBeLessThan(300);
			}
		});

		it("handles empty response body gracefully", async () => {
			mockFetch.mockResolvedValueOnce(errorResponse(403, "Forbidden"));
			await expect(listGranolaMeetings({}, mockEnv)).rejects.toThrow(/403 Forbidden/);

			mockFetch.mockResolvedValueOnce(errorResponse(403, "Forbidden"));
			try {
				await listGranolaMeetings({}, mockEnv);
				expect.unreachable("should have thrown");
			} catch (e) {
				expect(String(e)).not.toMatch(/ — $/);
			}
		});

		it("does not include credential in body excerpt", async () => {
			mockFetch.mockResolvedValueOnce(
				errorResponse(403, "Forbidden", "Your key grnl-test-key-123 is invalid"),
			);

			try {
				await listGranolaMeetings({}, mockEnv);
				expect.unreachable("should have thrown");
			} catch (e) {
				expect(String(e)).not.toContain("grnl-test-key");
			}
		});

		it("handles HTML response for listGranolaMeetings", async () => {
			mockFetch.mockResolvedValueOnce(htmlResponse("<html><body>502 Bad Gateway</body></html>"));
			await expect(listGranolaMeetings({}, mockEnv)).rejects.toThrow(/expected JSON/i);

			mockFetch.mockResolvedValueOnce(htmlResponse("<html><body>502 Bad Gateway</body></html>"));
			await expect(listGranolaMeetings({}, mockEnv)).rejects.toThrow(/502 Bad Gateway/);
		});

		it("handles HTML response for getGranolaMeeting", async () => {
			mockFetch.mockResolvedValueOnce(
				htmlResponse("<html><body>Service Unavailable</body></html>"),
			);
			await expect(getGranolaMeeting({ id: "n1" }, mockEnv)).rejects.toThrow(/expected JSON/i);
		});

		it("handles HTML response for queryGranolaMeetings", async () => {
			mockFetch.mockResolvedValueOnce(htmlResponse("<html>Error</html>"));
			await expect(queryGranolaMeetings({ query: "test" }, mockEnv)).rejects.toThrow(
				/expected JSON/i,
			);
		});

		it("handles HTML response mid-pagination in query", async () => {
			mockFetch.mockResolvedValueOnce(
				okResponse({ notes: [{ id: "n1", title: "Sprint" }], hasMore: true, cursor: "c1" }),
			);
			mockFetch.mockResolvedValueOnce(htmlResponse("<html>Error</html>"));

			await expect(queryGranolaMeetings({ query: "Sprint" }, mockEnv)).rejects.toThrow(
				/expected JSON/i,
			);
		});

		it("throws descriptive error when notes field is missing", async () => {
			mockFetch.mockResolvedValueOnce(okResponse({ documents: [{ id: "d1" }] }));
			await expect(queryGranolaMeetings({ query: "test" }, mockEnv)).rejects.toThrow(
				/unexpected shape/i,
			);

			mockFetch.mockResolvedValueOnce(okResponse({ documents: [{ id: "d1" }] }));
			await expect(queryGranolaMeetings({ query: "test" }, mockEnv)).rejects.toThrow(/documents/);
		});

		it("throws descriptive error when notes is not an array", async () => {
			mockFetch.mockResolvedValueOnce(okResponse({ notes: "deprecated" }));
			await expect(queryGranolaMeetings({ query: "test" }, mockEnv)).rejects.toThrow(
				/unexpected shape/i,
			);
		});
	});
});
