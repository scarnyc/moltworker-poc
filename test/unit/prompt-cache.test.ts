import { describe, expect, it } from "vitest";
import {
	detectCacheUsage,
	getCacheStrategy,
	getPromptCacheHeaders,
} from "../../src/routing/prompt-cache";

describe("Prompt Cache", () => {
	describe("getPromptCacheHeaders", () => {
		it("returns anthropic-beta header for anthropic", () => {
			const headers = getPromptCacheHeaders("anthropic");
			expect(headers["anthropic-beta"]).toBe("prompt-caching-2024-07-31");
		});

		it("returns empty headers for openai (caching is in body)", () => {
			const headers = getPromptCacheHeaders("openai");
			expect(Object.keys(headers)).toHaveLength(0);
		});

		it("returns empty headers for google (implicit caching)", () => {
			const headers = getPromptCacheHeaders("google");
			expect(Object.keys(headers)).toHaveLength(0);
		});
	});

	describe("detectCacheUsage", () => {
		it("detects OpenAI cache hit from prompt_tokens_details", () => {
			const response = {
				usage: {
					prompt_tokens: 100,
					completion_tokens: 50,
					total_tokens: 150,
					prompt_tokens_details: { cached_tokens: 80 },
				},
			};

			const result = detectCacheUsage("openai", response);
			expect(result.cached).toBe(true);
			expect(result.cachedTokens).toBe(80);
		});

		it("returns not cached for OpenAI with zero cached tokens", () => {
			const response = {
				usage: {
					prompt_tokens: 100,
					completion_tokens: 50,
					total_tokens: 150,
					prompt_tokens_details: { cached_tokens: 0 },
				},
			};

			const result = detectCacheUsage("openai", response);
			expect(result.cached).toBe(false);
			expect(result.cachedTokens).toBe(0);
		});

		it("detects Anthropic cache hit from cache_read_input_tokens", () => {
			const response = {
				usage: {
					input_tokens: 100,
					output_tokens: 50,
					cache_read_input_tokens: 80,
					cache_creation_input_tokens: 0,
				},
			};

			const result = detectCacheUsage("anthropic", response);
			expect(result.cached).toBe(true);
			expect(result.cachedTokens).toBe(80);
		});

		it("detects Anthropic cache creation (not a cache hit)", () => {
			const response = {
				usage: {
					input_tokens: 100,
					output_tokens: 50,
					cache_read_input_tokens: 0,
					cache_creation_input_tokens: 100,
				},
			};

			const result = detectCacheUsage("anthropic", response);
			expect(result.cached).toBe(false); // creation is not a "hit"
			expect(result.cachedTokens).toBe(100);
		});

		it("detects Google cache from cachedContentTokenCount", () => {
			const response = {
				usageMetadata: {
					promptTokenCount: 100,
					candidatesTokenCount: 50,
					totalTokenCount: 150,
					cachedContentTokenCount: 80,
				},
			};

			const result = detectCacheUsage("google", response);
			expect(result.cached).toBe(true);
			expect(result.cachedTokens).toBe(80);
		});

		it("returns not cached for null/undefined response body", () => {
			expect(detectCacheUsage("openai", null).cached).toBe(false);
			expect(detectCacheUsage("openai", undefined).cached).toBe(false);
		});

		it("returns not cached for non-object response body", () => {
			expect(detectCacheUsage("openai", "string").cached).toBe(false);
			expect(detectCacheUsage("openai", 42).cached).toBe(false);
		});

		it("returns not cached for missing usage field", () => {
			expect(detectCacheUsage("openai", {}).cached).toBe(false);
			expect(detectCacheUsage("anthropic", {}).cached).toBe(false);
			expect(detectCacheUsage("google", {}).cached).toBe(false);
		});
	});

	describe("getCacheStrategy", () => {
		it("returns body strategy for openai", () => {
			expect(getCacheStrategy("openai")).toContain("prompt_cache_retention");
		});

		it("returns header+body strategy for anthropic", () => {
			const strategy = getCacheStrategy("anthropic");
			expect(strategy).toContain("anthropic-beta");
			expect(strategy).toContain("cache_control");
		});

		it("returns implicit for google", () => {
			expect(getCacheStrategy("google")).toBe("implicit");
		});
	});
});
