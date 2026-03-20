import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	KeepGetSchema,
	KeepListSchema,
	keepGetTool,
	keepListTool,
	resetTokenCache,
} from "../../src/tools/google-read";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

const mockEnv = {
	GOOGLE_CLIENT_ID: "client-id",
	GOOGLE_CLIENT_SECRET: "client-secret",
	GOOGLE_REFRESH_TOKEN_READONLY: "refresh-token-readonly",
};

function mockTokenRefresh(): void {
	mockFetch.mockResolvedValueOnce({
		ok: true,
		json: async () => ({
			access_token: "ya29.read-token",
			expires_in: 3600,
			token_type: "Bearer",
		}),
	});
}

// ---------------------------------------------------------------------------
// Tool metadata
// ---------------------------------------------------------------------------

describe("Google Keep Read Tools — metadata", () => {
	it("keepListTool has requiresHitl: false (read-only)", () => {
		expect(keepListTool.requiresHitl).toBe(false);
	});

	it("keepGetTool has requiresHitl: false (read-only)", () => {
		expect(keepGetTool.requiresHitl).toBe(false);
	});

	it("keepListTool has credentialKey set", () => {
		expect(keepListTool.credentialKey).toBe("GOOGLE_REFRESH_TOKEN_READONLY");
	});

	it("keepGetTool has credentialKey set", () => {
		expect(keepGetTool.credentialKey).toBe("GOOGLE_REFRESH_TOKEN_READONLY");
	});

	it("tools have correct names", () => {
		expect(keepListTool.name).toBe("google_keep_list");
		expect(keepGetTool.name).toBe("google_keep_get");
	});
});

// ---------------------------------------------------------------------------
// Zod schema validation
// ---------------------------------------------------------------------------

describe("Keep Zod schemas", () => {
	describe("KeepListSchema", () => {
		it("applies default pageSize of 25", () => {
			const result = KeepListSchema.parse({});
			expect(result.pageSize).toBe(25);
		});

		it("filter is optional", () => {
			const result = KeepListSchema.parse({});
			expect(result.filter).toBeUndefined();
		});

		it("allows custom filter", () => {
			const result = KeepListSchema.parse({ filter: "trashed = false" });
			expect(result.filter).toBe("trashed = false");
		});

		it("rejects pageSize above 100", () => {
			expect(() => KeepListSchema.parse({ pageSize: 101 })).toThrow();
		});

		it("rejects pageSize below 1", () => {
			expect(() => KeepListSchema.parse({ pageSize: 0 })).toThrow();
		});

		it("allows custom pageSize within bounds", () => {
			const result = KeepListSchema.parse({ pageSize: 50 });
			expect(result.pageSize).toBe(50);
		});
	});

	describe("KeepGetSchema", () => {
		it("requires noteId", () => {
			expect(() => KeepGetSchema.parse({})).toThrow();
		});

		it("rejects empty noteId", () => {
			expect(() => KeepGetSchema.parse({ noteId: "" })).toThrow();
		});

		it("accepts valid noteId", () => {
			const result = KeepGetSchema.parse({ noteId: "abc123" });
			expect(result.noteId).toBe("abc123");
		});

		it("accepts noteId with hyphens and underscores", () => {
			const result = KeepGetSchema.parse({ noteId: "abc-123_def" });
			expect(result.noteId).toBe("abc-123_def");
		});

		it("rejects noteId with path traversal characters", () => {
			expect(() => KeepGetSchema.parse({ noteId: "../../../admin" })).toThrow();
		});

		it("rejects noteId with query string characters", () => {
			expect(() => KeepGetSchema.parse({ noteId: "abc?foo=bar" })).toThrow();
		});

		it("rejects noteId with slashes", () => {
			expect(() => KeepGetSchema.parse({ noteId: "abc/def" })).toThrow();
		});

		it("rejects noteId with hash", () => {
			expect(() => KeepGetSchema.parse({ noteId: "abc#section" })).toThrow();
		});
	});
});

// ---------------------------------------------------------------------------
// keep_list handler
// ---------------------------------------------------------------------------

describe("keepListTool.handler", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		resetTokenCache();
	});

	it("refreshes read-only token then calls Keep list API", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ notes: [] }),
		});

		await keepListTool.handler({}, mockEnv);

		expect(mockFetch.mock.calls[0]?.[0]).toBe("https://oauth2.googleapis.com/token");
		expect(mockFetch.mock.calls[1]?.[0]).toContain("keep.googleapis.com/v1/notes");
	});

	it("passes Bearer token in Authorization header", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ notes: [] }),
		});

		await keepListTool.handler({}, mockEnv);

		const headers = mockFetch.mock.calls[1]?.[1]?.headers as Record<string, string>;
		expect(headers.Authorization).toBe("Bearer ya29.read-token");
	});

	it("returns empty notes array when Keep has no notes", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({}),
		});

		const result = await keepListTool.handler({}, mockEnv);
		const parsed = JSON.parse(result.content);
		expect(parsed.notes).toEqual([]);
	});

	it("returns note summaries with title, snippet, timestamps", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({
				notes: [
					{
						name: "notes/abc123",
						title: "Shopping List",
						body: { text: { text: "Milk, eggs, bread" } },
						createTime: "2026-03-18T10:00:00Z",
						updateTime: "2026-03-18T12:00:00Z",
					},
				],
			}),
		});

		const result = await keepListTool.handler({}, mockEnv);
		const parsed = JSON.parse(result.content);

		expect(parsed.notes).toHaveLength(1);
		expect(parsed.notes[0]).toEqual({
			noteId: "abc123",
			title: "Shopping List",
			snippet: "Milk, eggs, bread",
			createTime: "2026-03-18T10:00:00Z",
			updateTime: "2026-03-18T12:00:00Z",
		});
	});

	it("truncates snippet to 200 characters", async () => {
		mockTokenRefresh();
		const longText = "A".repeat(300);
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({
				notes: [
					{
						name: "notes/long1",
						title: "Long Note",
						body: { text: { text: longText } },
					},
				],
			}),
		});

		const result = await keepListTool.handler({}, mockEnv);
		const parsed = JSON.parse(result.content);
		expect(parsed.notes[0].snippet).toHaveLength(200);
	});

	it("includes filter in query params when provided", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ notes: [] }),
		});

		await keepListTool.handler({ filter: "trashed = false" }, mockEnv);

		const url = mockFetch.mock.calls[1]?.[0] as string;
		expect(url).toContain("filter=");
	});

	it("sends pageSize as query param", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ notes: [] }),
		});

		await keepListTool.handler({ pageSize: 10 }, mockEnv);

		const url = mockFetch.mock.calls[1]?.[0] as string;
		expect(url).toContain("pageSize=10");
	});

	it("throws on Keep API error", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: false,
			status: 403,
			statusText: "Forbidden",
		});

		await expect(keepListTool.handler({}, mockEnv)).rejects.toThrow(
			"Google API error: 403 Forbidden",
		);
	});

	it("handles notes with missing body gracefully", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({
				notes: [
					{
						name: "notes/nobody",
						title: "Empty Note",
					},
				],
			}),
		});

		const result = await keepListTool.handler({}, mockEnv);
		const parsed = JSON.parse(result.content);
		expect(parsed.notes[0].snippet).toBe("");
	});
});

// ---------------------------------------------------------------------------
// keep_get handler
// ---------------------------------------------------------------------------

describe("keepGetTool.handler", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		resetTokenCache();
	});

	it("refreshes token then calls Keep get API", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({
				name: "notes/abc123",
				title: "Test Note",
				body: { text: { text: "Hello" } },
			}),
		});

		await keepGetTool.handler({ noteId: "abc123" }, mockEnv);

		expect(mockFetch.mock.calls[0]?.[0]).toBe("https://oauth2.googleapis.com/token");
		expect(mockFetch.mock.calls[1]?.[0]).toBe("https://keep.googleapis.com/v1/notes/abc123");
	});

	it("returns full note content", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({
				name: "notes/xyz789",
				title: "My Note",
				body: { text: { text: "Full note body content here." } },
				createTime: "2026-03-18T10:00:00Z",
				updateTime: "2026-03-18T12:00:00Z",
				trashed: false,
			}),
		});

		const result = await keepGetTool.handler({ noteId: "xyz789" }, mockEnv);
		const parsed = JSON.parse(result.content);

		expect(parsed).toEqual({
			noteId: "xyz789",
			title: "My Note",
			body: "Full note body content here.",
			createTime: "2026-03-18T10:00:00Z",
			updateTime: "2026-03-18T12:00:00Z",
			trashed: false,
		});
	});

	it("handles note with missing body gracefully", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({
				name: "notes/empty1",
				title: "Empty",
			}),
		});

		const result = await keepGetTool.handler({ noteId: "empty1" }, mockEnv);
		const parsed = JSON.parse(result.content);
		expect(parsed.body).toBe("");
		expect(parsed.trashed).toBe(false);
	});

	it("passes Bearer token in Authorization header", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({
				name: "notes/t1",
				title: "Token Test",
			}),
		});

		await keepGetTool.handler({ noteId: "t1" }, mockEnv);

		const headers = mockFetch.mock.calls[1]?.[1]?.headers as Record<string, string>;
		expect(headers.Authorization).toBe("Bearer ya29.read-token");
	});

	it("throws on Keep API error", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: false,
			status: 404,
			statusText: "Not Found",
		});

		await expect(keepGetTool.handler({ noteId: "nonexistent" }, mockEnv)).rejects.toThrow(
			"Google API error: 404 Not Found",
		);
	});
});
