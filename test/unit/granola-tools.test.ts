import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GranolaDeps } from "../../src/tools/granola";
import {
	getGranolaMeeting,
	listGranolaMeetings,
	queryGranolaMeetings,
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
});
