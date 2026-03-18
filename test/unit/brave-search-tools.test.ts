import { beforeEach, describe, expect, it, vi } from "vitest";
import { braveSearch } from "../../src/tools/brave-search";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

const mockEnv = {
	BRAVE_SEARCH_KEY: "BSA-test-key-123",
};

describe("Brave Search", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("calls Brave Search API with correct auth", async () => {
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({
				web: { results: [{ title: "Result", url: "https://example.com" }] },
			}),
		});

		await braveSearch({ query: "cloudflare workers" }, mockEnv);

		expect(mockFetch).toHaveBeenCalledWith(
			expect.stringContaining("api.search.brave.com"),
			expect.objectContaining({
				headers: expect.objectContaining({
					"X-Subscription-Token": "BSA-test-key-123",
				}),
			}),
		);
	});

	it("defaults count to 5", async () => {
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ web: { results: [] } }),
		});

		await braveSearch({ query: "test" }, mockEnv);

		const url = mockFetch.mock.calls[0]?.[0] as string;
		expect(url).toContain("count=5");
	});

	it("respects custom count", async () => {
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ web: { results: [] } }),
		});

		await braveSearch({ query: "test", count: 10 }, mockEnv);

		const url = mockFetch.mock.calls[0]?.[0] as string;
		expect(url).toContain("count=10");
	});

	it("validates query is non-empty", async () => {
		await expect(braveSearch({ query: "" }, mockEnv)).rejects.toThrow();
	});

	it("encodes query in URL", async () => {
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ web: { results: [] } }),
		});

		await braveSearch({ query: "cloudflare workers" }, mockEnv);

		const url = mockFetch.mock.calls[0]?.[0] as string;
		expect(url).toContain("q=cloudflare");
	});

	it("returns content field with JSON string", async () => {
		const apiResponse = { web: { results: [{ title: "CF", url: "https://cf.com" }] } };
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => apiResponse,
		});

		const result = await braveSearch({ query: "cloudflare" }, mockEnv);
		expect(result).toHaveProperty("content");
		const parsed = JSON.parse(result.content);
		expect(parsed).toHaveProperty("web");
	});

	it("throws on API error", async () => {
		mockFetch.mockResolvedValueOnce({
			ok: false,
			status: 429,
			statusText: "Too Many Requests",
		});

		await expect(braveSearch({ query: "test" }, mockEnv)).rejects.toThrow(
			"Brave search failed: 429 Too Many Requests",
		);
	});
});
