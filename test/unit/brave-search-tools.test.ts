import { beforeEach, describe, expect, it, vi } from "vitest";
import { braveSearch, extractBraveResults } from "../../src/tools/brave-search";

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

describe("extractBraveResults", () => {
	it("extracts only web results from full API response", () => {
		const fullApiResponse = {
			query: { original: "cloudflare workers" },
			web: {
				results: [
					{
						title: "Cloudflare Workers",
						url: "https://workers.cloudflare.com",
						description: "Build serverless apps",
						age: "2d",
						extra_snippets: ["lots of noise"],
						deep_results: { some: "data" },
					},
					{
						title: "Workers Docs",
						url: "https://developers.cloudflare.com/workers",
						description: "Documentation",
						age: "5d",
					},
				],
			},
			mixed: { type: "blended", main: [] },
			type: "search",
		};

		const result = extractBraveResults(fullApiResponse, 5);

		expect(result.web).toHaveLength(2);
		expect(result.web[0]).toEqual({
			title: "Cloudflare Workers",
			url: "https://workers.cloudflare.com",
			description: "Build serverless apps",
			age: "2d",
		});
		// Should NOT have extra_snippets or deep_results
		expect(result.web[0]).not.toHaveProperty("extra_snippets");
		expect(result.web[0]).not.toHaveProperty("deep_results");
		// Should NOT have top-level mixed, type fields
		expect(result).not.toHaveProperty("mixed");
		expect(result).not.toHaveProperty("type");
	});

	it("includes news results when present, capped at 3", () => {
		const data = {
			query: { original: "test" },
			web: { results: [] },
			news: {
				results: [
					{ title: "News 1", url: "https://news1.com", description: "First" },
					{ title: "News 2", url: "https://news2.com", description: "Second" },
					{ title: "News 3", url: "https://news3.com", description: "Third" },
					{ title: "News 4", url: "https://news4.com", description: "Fourth" },
					{ title: "News 5", url: "https://news5.com", description: "Fifth" },
				],
			},
		};

		const result = extractBraveResults(data, 5);

		expect(result.news).toHaveLength(3);
		expect(result.news[2].title).toBe("News 3");
	});

	it("truncates description to 300 chars", () => {
		const longDesc = "A".repeat(500);
		const data = {
			query: { original: "test" },
			web: {
				results: [{ title: "Long", url: "https://long.com", description: longDesc, age: "1d" }],
			},
		};

		const result = extractBraveResults(data, 5);

		expect(result.web[0].description).toHaveLength(300);
		expect(result.web[0].description).toBe("A".repeat(300));
	});

	it("includes infobox summary when present", () => {
		const data = {
			query: { original: "cloudflare" },
			web: { results: [] },
			infobox: {
				results: [
					{
						title: "Cloudflare, Inc.",
						description: "American web infrastructure company",
						url: "https://cloudflare.com",
						extra_field: "should be excluded",
					},
				],
			},
		};

		const result = extractBraveResults(data, 5);

		expect(result.infobox).toEqual({
			title: "Cloudflare, Inc.",
			description: "American web infrastructure company",
			url: "https://cloudflare.com",
		});
		expect((result.infobox as Record<string, unknown>).extra_field).toBeUndefined();
	});

	it("handles missing web results gracefully", () => {
		const result = extractBraveResults({}, 5);

		expect(result.web).toEqual([]);
		expect(result.news).toEqual([]);
		expect(result.infobox).toBeNull();
		expect(result.query).toBeUndefined();
	});

	it("preserves query field in output", () => {
		const data = {
			query: { original: "cloudflare", altered: "cloudflare inc" },
			web: { results: [] },
		};

		const result = extractBraveResults(data, 5);

		expect(result.query).toEqual({ original: "cloudflare", altered: "cloudflare inc" });
	});

	it("respects count parameter", () => {
		const data = {
			query: { original: "test" },
			web: {
				results: [
					{ title: "R1", url: "https://r1.com", description: "Desc 1" },
					{ title: "R2", url: "https://r2.com", description: "Desc 2" },
					{ title: "R3", url: "https://r3.com", description: "Desc 3" },
					{ title: "R4", url: "https://r4.com", description: "Desc 4" },
					{ title: "R5", url: "https://r5.com", description: "Desc 5" },
				],
			},
		};

		const result = extractBraveResults(data, 2);

		expect(result.web).toHaveLength(2);
		expect(result.web[0].title).toBe("R1");
		expect(result.web[1].title).toBe("R2");
	});

	it("truncates news description to 200 chars", () => {
		const longDesc = "B".repeat(400);
		const data = {
			query: { original: "test" },
			web: { results: [] },
			news: {
				results: [{ title: "News", url: "https://news.com", description: longDesc }],
			},
		};

		const result = extractBraveResults(data, 5);

		expect(result.news[0].description).toHaveLength(200);
	});

	it("truncates infobox description to 500 chars", () => {
		const longDesc = "C".repeat(800);
		const data = {
			query: { original: "test" },
			web: { results: [] },
			infobox: {
				results: [{ title: "Info", description: longDesc, url: "https://info.com" }],
			},
		};

		const result = extractBraveResults(data, 5);

		expect(result.infobox?.description).toHaveLength(500);
	});

	it("handles non-string title/url fields gracefully", () => {
		const data = {
			query: { original: "test" },
			web: {
				results: [
					{ title: 42, url: null, description: "valid" },
					{ title: undefined, url: true },
				],
			},
		};
		const result = extractBraveResults(data, 5);
		expect(result.web[0].title).toBe("");
		expect(result.web[0].url).toBe("");
		expect(result.web[1].title).toBe("");
		expect(result.web[1].url).toBe("");
	});

	it("returns typed query object with original and altered fields", () => {
		const data = {
			query: { original: "cf workers", altered: "cloudflare workers" },
			web: { results: [] },
		};
		const result = extractBraveResults(data, 5);
		expect(result.query?.original).toBe("cf workers");
		expect(result.query?.altered).toBe("cloudflare workers");
	});

	it("handler uses extractBraveResults to reduce output size", async () => {
		const largeApiResponse = {
			query: { original: "test" },
			web: {
				results: [
					{
						title: "Result",
						url: "https://example.com",
						description: "Short desc",
						age: "1d",
						extra_snippets: ["noise"],
						deep_results: { heavy: "data" },
						profile: { name: "Example" },
					},
				],
			},
			mixed: { type: "blended", main: [1, 2, 3] },
			type: "search",
			discussions: { results: [] },
		};

		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => largeApiResponse,
		});

		const result = await braveSearch({ query: "test", count: 5 }, mockEnv);
		const parsed = JSON.parse(result.content);

		// Should have extracted structure, not raw API response
		expect(parsed.web).toBeDefined();
		expect(parsed.web[0]).not.toHaveProperty("extra_snippets");
		expect(parsed).not.toHaveProperty("mixed");
		expect(parsed).not.toHaveProperty("discussions");
	});
});
