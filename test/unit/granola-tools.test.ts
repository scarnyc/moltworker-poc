import { beforeEach, describe, expect, it, vi } from "vitest";
import { getGranolaMeeting, listGranolaMeetings } from "../../src/tools/granola";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

const mockEnv = {
	GRANOLA_API_KEY: "grnl-test-key-123",
};

describe("Granola Tools", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	describe("listGranolaMeetings", () => {
		it("calls Granola API with correct auth header", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ meetings: [{ id: "m1", title: "Standup" }] }),
			});

			await listGranolaMeetings({ date: "2026-03-17" }, mockEnv);

			expect(mockFetch).toHaveBeenCalledWith(
				expect.stringContaining("api.granola.ai"),
				expect.objectContaining({
					headers: expect.objectContaining({
						Authorization: expect.stringContaining("Bearer grnl-test-key-123"),
					}),
				}),
			);
		});

		it("includes date in query param", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ meetings: [] }),
			});

			await listGranolaMeetings({ date: "2026-03-17" }, mockEnv);

			const url = mockFetch.mock.calls[0]?.[0] as string;
			expect(url).toContain("date=2026-03-17");
		});

		it("returns meetings in content field", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ meetings: [{ id: "m1", title: "Standup" }] }),
			});

			const result = await listGranolaMeetings({ date: "2026-03-17" }, mockEnv);
			expect(result).toHaveProperty("content");
			const parsed = JSON.parse(result.content);
			expect(parsed).toHaveProperty("meetings");
		});

		it("validates date format — rejects non-date string", async () => {
			await expect(listGranolaMeetings({ date: "not-a-date" }, mockEnv)).rejects.toThrow();
		});

		it("validates date format — rejects wrong format", async () => {
			await expect(listGranolaMeetings({ date: "03/17/2026" }, mockEnv)).rejects.toThrow();
		});

		it("throws on API error", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: false,
				status: 403,
				statusText: "Forbidden",
			});

			await expect(listGranolaMeetings({ date: "2026-03-17" }, mockEnv)).rejects.toThrow(
				"Granola list failed: 403 Forbidden",
			);
		});
	});

	describe("getGranolaMeeting", () => {
		it("fetches single meeting by ID", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ id: "m1", title: "Standup", transcript: "..." }),
			});

			const result = await getGranolaMeeting({ id: "m1" }, mockEnv);
			expect(result).toHaveProperty("content");
			const parsed = JSON.parse(result.content);
			expect(parsed).toHaveProperty("id", "m1");
		});

		it("calls correct URL with meeting ID", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ id: "meeting-abc", title: "Planning" }),
			});

			await getGranolaMeeting({ id: "meeting-abc" }, mockEnv);

			const url = mockFetch.mock.calls[0]?.[0] as string;
			expect(url).toContain("/meetings/meeting-abc");
		});

		it("validates ID is non-empty", async () => {
			await expect(getGranolaMeeting({ id: "" }, mockEnv)).rejects.toThrow();
		});

		it("throws on API error", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: false,
				status: 404,
				statusText: "Not Found",
			});

			await expect(getGranolaMeeting({ id: "bad-id" }, mockEnv)).rejects.toThrow(
				"Granola fetch failed: 404 Not Found",
			);
		});
	});
});
