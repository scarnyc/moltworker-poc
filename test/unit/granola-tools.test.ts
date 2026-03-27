import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GranolaDeps } from "../../src/tools/granola";
import {
	getGranolaMeeting,
	listGranolaMeetings,
	queryGranolaMeetings,
	truncateGranolaContent,
} from "../../src/tools/granola";

function mockKV() {
	const store = new Map<string, string>();
	return {
		get: vi.fn((key: string) => Promise.resolve(store.get(key) ?? null)),
		put: vi.fn((key: string, value: string) => {
			store.set(key, value);
			return Promise.resolve();
		}),
		store,
	};
}

const mockEnv = {
	GRANOLA_OAUTH_TOKEN: "test-oauth-token",
	GRANOLA_REFRESH_TOKEN: "test-refresh-token",
	GRANOLA_CLIENT_ID: "test-client-id",
	KV: mockKV() as unknown as KVNamespace,
};

/** DI mock — replaces GranolaMcpClient with a stub that records callTool calls. */
function mockDeps(callTool: ReturnType<typeof vi.fn>): GranolaDeps {
	return {
		createClient: () => ({ callTool, resetSession: vi.fn() }) as any,
	};
}

describe("Granola Tools (MCP Proxy)", () => {
	let mockCallTool: ReturnType<typeof vi.fn>;
	let deps: GranolaDeps;

	beforeEach(() => {
		vi.clearAllMocks();
		mockCallTool = vi.fn();
		deps = mockDeps(mockCallTool);
	});

	describe("listGranolaMeetings", () => {
		it("calls list_meetings with default time_range", async () => {
			mockCallTool.mockResolvedValueOnce({ meetings: [] });
			const result = await listGranolaMeetings({}, mockEnv, deps);
			expect(mockCallTool).toHaveBeenCalledWith("list_meetings", {
				time_range: "last_30_days",
			});
			expect(JSON.parse(result.content)).toEqual({ meetings: [] });
		});

		it("passes custom time_range", async () => {
			mockCallTool.mockResolvedValueOnce({ meetings: [] });
			await listGranolaMeetings({ time_range: "last_week" }, mockEnv, deps);
			expect(mockCallTool).toHaveBeenCalledWith("list_meetings", {
				time_range: "last_week",
			});
		});

		it("passes custom date range", async () => {
			mockCallTool.mockResolvedValueOnce({ meetings: [] });
			await listGranolaMeetings(
				{
					time_range: "custom",
					custom_start: "2026-03-16T00:00:00Z",
					custom_end: "2026-03-22T23:59:59Z",
				},
				mockEnv,
				deps,
			);
			expect(mockCallTool).toHaveBeenCalledWith("list_meetings", {
				time_range: "custom",
				custom_start: "2026-03-16T00:00:00Z",
				custom_end: "2026-03-22T23:59:59Z",
			});
		});

		it("accepts date with timezone offset", async () => {
			mockCallTool.mockResolvedValueOnce({ meetings: [] });
			await listGranolaMeetings(
				{ time_range: "custom", custom_start: "2026-03-16T00:00:00-04:00" },
				mockEnv,
				deps,
			);
			expect(mockCallTool).toHaveBeenCalledTimes(1);
		});

		it("rejects date-only string", async () => {
			await expect(
				listGranolaMeetings({ time_range: "custom", custom_start: "2026-03-16" }, mockEnv, deps),
			).rejects.toThrow();
		});

		it("rejects invalid time_range", async () => {
			await expect(
				listGranolaMeetings({ time_range: "yesterday" as any }, mockEnv, deps),
			).rejects.toThrow();
		});
	});

	describe("getGranolaMeeting", () => {
		it("calls get_meetings with meeting ID array", async () => {
			mockCallTool.mockResolvedValueOnce({ id: "m1", title: "Standup" });
			const result = await getGranolaMeeting({ id: "m1" }, mockEnv, deps);
			expect(mockCallTool).toHaveBeenCalledWith("get_meetings", { meeting_ids: ["m1"] });
			expect(JSON.parse(result.content).title).toBe("Standup");
		});

		it("calls get_meeting_transcript when include_transcript is true", async () => {
			mockCallTool.mockResolvedValueOnce({ transcript: "Hello..." });
			await getGranolaMeeting({ id: "m1", include_transcript: true }, mockEnv, deps);
			expect(mockCallTool).toHaveBeenCalledWith("get_meeting_transcript", { meeting_id: "m1" });
		});

		it("validates ID is non-empty", async () => {
			await expect(getGranolaMeeting({ id: "" }, mockEnv, deps)).rejects.toThrow();
		});
	});

	describe("queryGranolaMeetings", () => {
		it("calls query_granola_meetings with query string", async () => {
			mockCallTool.mockResolvedValueOnce({ answer: "Meeting summary..." });
			const result = await queryGranolaMeetings({ query: "sprint planning" }, mockEnv, deps);
			expect(mockCallTool).toHaveBeenCalledWith("query_granola_meetings", {
				query: "sprint planning",
			});
			expect(JSON.parse(result.content).answer).toBe("Meeting summary...");
		});

		it("rejects query shorter than 2 characters", async () => {
			await expect(queryGranolaMeetings({ query: "a" }, mockEnv, deps)).rejects.toThrow();
		});
	});

	describe("credential handling", () => {
		it("does not leak OAuth token in tool output", async () => {
			mockCallTool.mockResolvedValueOnce({ meetings: [] });
			const result = await listGranolaMeetings({}, mockEnv, deps);
			expect(result.content).not.toContain("test-oauth-token");
		});
	});

	describe("content truncation", () => {
		it("truncates transcript content to 2000 chars with marker", async () => {
			const longTranscript = "W".repeat(5000);
			mockCallTool.mockResolvedValueOnce({ transcript: longTranscript });

			const result = await getGranolaMeeting({ id: "m1", include_transcript: true }, mockEnv, deps);
			const parsed = JSON.parse(result.content);

			expect(parsed.transcript).toHaveLength(2000 + " [truncated]".length);
			expect(parsed.transcript).toContain("[truncated]");
		});

		it("does not truncate short content", async () => {
			const shortTranscript = "Hello world";
			mockCallTool.mockResolvedValueOnce({ transcript: shortTranscript });

			const result = await getGranolaMeeting({ id: "m1", include_transcript: true }, mockEnv, deps);
			const parsed = JSON.parse(result.content);

			expect(parsed.transcript).toBe("Hello world");
		});

		it("truncates notes content to 2000 chars", async () => {
			const longNotes = "N".repeat(5000);
			mockCallTool.mockResolvedValueOnce({ id: "m1", title: "Meeting", notes: longNotes });

			const result = await getGranolaMeeting({ id: "m1" }, mockEnv, deps);
			const parsed = JSON.parse(result.content);

			expect(parsed.notes).toHaveLength(2000 + " [truncated]".length);
			expect(parsed.notes).toContain("[truncated]");
		});

		it("truncates query answer content to 2000 chars", async () => {
			const longAnswer = "A".repeat(5000);
			mockCallTool.mockResolvedValueOnce({ answer: longAnswer });

			const result = await queryGranolaMeetings({ query: "sprint planning" }, mockEnv, deps);
			const parsed = JSON.parse(result.content);

			expect(parsed.answer).toHaveLength(2000 + " [truncated]".length);
			expect(parsed.answer).toContain("[truncated]");
		});
	});
});

describe("truncateGranolaContent", () => {
	it("truncates long string fields in an object", () => {
		const data = {
			transcript: "T".repeat(3000),
			title: "Short title",
			count: 42,
		};

		const result = truncateGranolaContent(data);

		expect(result.transcript).toHaveLength(2000 + " [truncated]".length);
		expect(result.transcript).toContain(" [truncated]");
		expect(result.title).toBe("Short title");
		expect(result.count).toBe(42);
	});

	it("handles non-object data by returning as-is", () => {
		expect(truncateGranolaContent("just a string")).toBe("just a string");
		expect(truncateGranolaContent(42)).toBe(42);
		expect(truncateGranolaContent(null)).toBeNull();
	});

	it("handles nested arrays of meetings", () => {
		const data = {
			meetings: [
				{ id: "m1", notes: "N".repeat(3000) },
				{ id: "m2", notes: "Short" },
			],
		};

		const result = truncateGranolaContent(data) as typeof data;

		expect(result.meetings[0].notes).toHaveLength(2000 + " [truncated]".length);
		expect(result.meetings[1].notes).toBe("Short");
	});

	it("preserves exactly 2000 char content without truncation marker", () => {
		const data = { notes: "E".repeat(2000) };
		const result = truncateGranolaContent(data) as typeof data;
		expect(result.notes).toHaveLength(2000);
		expect(result.notes).not.toContain("[truncated]");
	});

	it("truncates top-level strings exceeding limit", () => {
		const longString = "x".repeat(3000);
		const result = truncateGranolaContent(longString);
		expect(typeof result).toBe("string");
		expect((result as string).length).toBe(2000 + " [truncated]".length);
		expect(result as string).toContain(" [truncated]");
	});
});
