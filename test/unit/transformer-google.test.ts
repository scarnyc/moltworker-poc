import { describe, expect, it } from "vitest";
import { googleTransformer } from "../../src/routing/transformers/google";
import type { OpenAIRequestBody } from "../../src/routing/transformers/types";
import type { Env } from "../../src/types";

const mockEnv = {
	GOOGLE_AI_KEY: "AIzaTest-Google-Key-12345",
	CF_AIG_TOKEN: "cf-aig-test-token",
} as unknown as Env;

const gatewayBase = "https://gateway.ai.cloudflare.com/v1/acct/gw";

describe("Google (Gemini) Transformer", () => {
	describe("transformRequest", () => {
		it("converts messages to Gemini contents format", () => {
			const body: OpenAIRequestBody = {
				model: "gemini-3.1-flash-lite",
				messages: [{ role: "user", content: "Hello" }],
			};

			const result = googleTransformer.transformRequest(
				body,
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			const parsed = JSON.parse(result.body);

			expect(parsed.contents).toBeDefined();
			expect(parsed.contents[0].role).toBe("user");
			expect(parsed.contents[0].parts[0].text).toBe("Hello");
		});

		it("maps assistant role to model role", () => {
			const body: OpenAIRequestBody = {
				model: "gemini-3.1-flash-lite",
				messages: [
					{ role: "user", content: "Hi" },
					{ role: "assistant", content: "Hello!" },
					{ role: "user", content: "Thanks" },
				],
			};

			const result = googleTransformer.transformRequest(
				body,
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			const parsed = JSON.parse(result.body);

			expect(parsed.contents[1].role).toBe("model");
		});

		it("extracts system messages to systemInstruction", () => {
			const body: OpenAIRequestBody = {
				model: "gemini-3.1-flash-lite",
				messages: [
					{ role: "system", content: "You are helpful." },
					{ role: "user", content: "Hi" },
				],
			};

			const result = googleTransformer.transformRequest(
				body,
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			const parsed = JSON.parse(result.body);

			expect(parsed.systemInstruction).toBeDefined();
			expect(parsed.systemInstruction.parts[0].text).toBe("You are helpful.");
			// No system messages in contents
			expect(parsed.contents.every((c: { role: string }) => c.role !== "system")).toBe(true);
		});

		it("maps tool role to user with prefix", () => {
			const body: OpenAIRequestBody = {
				model: "gemini-3.1-flash-lite",
				messages: [
					{ role: "user", content: "Search" },
					{ role: "assistant", content: "Searching..." },
					{ role: "tool", content: "results here", name: "brave_search" },
				],
			};

			const result = googleTransformer.transformRequest(
				body,
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			const parsed = JSON.parse(result.body);

			const userContents = parsed.contents.filter((c: { role: string }) => c.role === "user");
			const lastUser = userContents[userContents.length - 1];
			const toolPart = lastUser.parts.find(
				(p: { text: string }) => typeof p.text === "string" && p.text.includes("brave_search"),
			);
			expect(toolPart).toBeDefined();
			expect(toolPart.text).toContain("[Tool result: brave_search]");
		});

		it("merges consecutive same-role messages for alternation", () => {
			const body: OpenAIRequestBody = {
				model: "gemini-3.1-flash-lite",
				messages: [
					{ role: "user", content: "Part 1" },
					{ role: "user", content: "Part 2" },
				],
			};

			const result = googleTransformer.transformRequest(
				body,
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			const parsed = JSON.parse(result.body);

			// Should be merged — one content entry with multiple parts
			expect(parsed.contents).toHaveLength(1);
			expect(parsed.contents[0].parts).toHaveLength(2);
		});

		it("constructs correct Gemini generateContent URL with model and API key", () => {
			const body: OpenAIRequestBody = {
				model: "gemini-3.1-flash-lite",
				messages: [{ role: "user", content: "Hi" }],
			};

			const result = googleTransformer.transformRequest(
				body,
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			expect(result.url).toContain(
				"/google-ai-studio/v1beta/models/gemini-3.1-flash-lite:generateContent",
			);
			expect(result.url).toContain("key=AIzaTest-Google-Key-12345");
		});

		it("URL-encodes the model name", () => {
			const body: OpenAIRequestBody = {
				model: "gemini-2.0-flash lite",
				messages: [{ role: "user", content: "Hi" }],
			};

			const result = googleTransformer.transformRequest(
				body,
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			expect(result.url).toContain("gemini-2.0-flash%20lite");
		});

		it("includes cf-aig-authorization header but no API key in headers", () => {
			const body: OpenAIRequestBody = {
				model: "gemini-3.1-flash-lite",
				messages: [{ role: "user", content: "Hi" }],
			};

			const result = googleTransformer.transformRequest(
				body,
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			expect(result.headers["cf-aig-authorization"]).toBe("Bearer cf-aig-test-token");
			// Google auth is via query param, not header
			expect(result.headers.Authorization).toBeUndefined();
			expect(result.headers["x-api-key"]).toBeUndefined();
		});

		it("maps temperature to generationConfig", () => {
			const body: OpenAIRequestBody = {
				model: "gemini-3.1-flash-lite",
				messages: [{ role: "user", content: "Hi" }],
				temperature: 0.8,
			};

			const result = googleTransformer.transformRequest(
				body,
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			const parsed = JSON.parse(result.body);
			expect(parsed.generationConfig.temperature).toBe(0.8);
		});

		it("maps max_tokens to maxOutputTokens in generationConfig", () => {
			const body: OpenAIRequestBody = {
				model: "gemini-3.1-flash-lite",
				messages: [{ role: "user", content: "Hi" }],
				max_tokens: 2000,
			};

			const result = googleTransformer.transformRequest(
				body,
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			const parsed = JSON.parse(result.body);
			expect(parsed.generationConfig.maxOutputTokens).toBe(2000);
		});

		it("omits generationConfig when no generation params set", () => {
			const body: OpenAIRequestBody = {
				model: "gemini-3.1-flash-lite",
				messages: [{ role: "user", content: "Hi" }],
			};

			const result = googleTransformer.transformRequest(
				body,
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			const parsed = JSON.parse(result.body);
			expect(parsed.generationConfig).toBeUndefined();
		});

		it("omits systemInstruction when no system messages", () => {
			const body: OpenAIRequestBody = {
				model: "gemini-3.1-flash-lite",
				messages: [{ role: "user", content: "Hi" }],
			};

			const result = googleTransformer.transformRequest(
				body,
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			const parsed = JSON.parse(result.body);
			expect(parsed.systemInstruction).toBeUndefined();
		});
	});

	describe("normalizeResponse", () => {
		it("converts Gemini response to OpenAI format", () => {
			const geminiResponse = {
				candidates: [
					{
						content: { parts: [{ text: "Hello from Gemini!" }], role: "model" },
						finishReason: "STOP",
					},
				],
				usageMetadata: {
					promptTokenCount: 10,
					candidatesTokenCount: 5,
					totalTokenCount: 15,
				},
				modelVersion: "gemini-3.1-flash-lite",
			};

			const result = googleTransformer.normalizeResponse(geminiResponse);

			expect(result.object).toBe("chat.completion");
			expect(result.model).toBe("gemini-3.1-flash-lite");
			expect(result.choices[0].message.role).toBe("assistant");
			expect(result.choices[0].message.content).toBe("Hello from Gemini!");
			expect(result.choices[0].finish_reason).toBe("stop");
		});

		it("maps STOP to stop finish_reason", () => {
			const resp = createGeminiResponse("STOP");
			expect(googleTransformer.normalizeResponse(resp).choices[0].finish_reason).toBe("stop");
		});

		it("maps MAX_TOKENS to length finish_reason", () => {
			const resp = createGeminiResponse("MAX_TOKENS");
			expect(googleTransformer.normalizeResponse(resp).choices[0].finish_reason).toBe("length");
		});

		it("maps SAFETY to content_filter finish_reason", () => {
			const resp = createGeminiResponse("SAFETY");
			expect(googleTransformer.normalizeResponse(resp).choices[0].finish_reason).toBe(
				"content_filter",
			);
		});

		it("maps RECITATION to content_filter finish_reason", () => {
			const resp = createGeminiResponse("RECITATION");
			expect(googleTransformer.normalizeResponse(resp).choices[0].finish_reason).toBe(
				"content_filter",
			);
		});

		it("correctly maps usage tokens", () => {
			const resp = {
				candidates: [{ content: { parts: [{ text: "Hi" }], role: "model" }, finishReason: "STOP" }],
				usageMetadata: {
					promptTokenCount: 100,
					candidatesTokenCount: 50,
					totalTokenCount: 150,
				},
			};

			const result = googleTransformer.normalizeResponse(resp);
			expect(result.usage?.prompt_tokens).toBe(100);
			expect(result.usage?.completion_tokens).toBe(50);
			expect(result.usage?.total_tokens).toBe(150);
		});

		it("includes cached token details when present", () => {
			const resp = {
				candidates: [{ content: { parts: [{ text: "Hi" }], role: "model" }, finishReason: "STOP" }],
				usageMetadata: {
					promptTokenCount: 100,
					candidatesTokenCount: 50,
					totalTokenCount: 150,
					cachedContentTokenCount: 80,
				},
			};

			const result = googleTransformer.normalizeResponse(resp);
			expect(result.usage?.prompt_tokens_details?.cached_tokens).toBe(80);
		});

		it("returns null content for empty candidates", () => {
			const resp = {
				candidates: [{ content: { parts: [], role: "model" }, finishReason: "STOP" }],
				usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 0, totalTokenCount: 1 },
			};

			const result = googleTransformer.normalizeResponse(resp);
			expect(result.choices[0].message.content).toBeNull();
		});

		it("handles empty candidates array gracefully", () => {
			const resp = {
				candidates: [],
				usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 0, totalTokenCount: 5 },
			};

			const result = googleTransformer.normalizeResponse(resp);
			// With no candidates, firstCandidate is undefined — content should be null
			expect(result.choices[0].message.content).toBeNull();
			expect(result.choices[0].finish_reason).toBeNull();
			expect(result.usage?.prompt_tokens).toBe(5);
		});

		it("handles missing candidates field gracefully", () => {
			const resp = {
				usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 0, totalTokenCount: 3 },
			};

			const result = googleTransformer.normalizeResponse(resp);
			// With no candidates field, firstCandidate is undefined — content should be null
			expect(result.choices[0].message.content).toBeNull();
			expect(result.choices[0].finish_reason).toBeNull();
			expect(result.usage?.prompt_tokens).toBe(3);
		});
	});

	describe("needsNormalization", () => {
		it("is true — Gemini responses need conversion to OpenAI format", () => {
			expect(googleTransformer.needsNormalization).toBe(true);
		});
	});
});

// Helper to create a minimal Gemini response with a specific finish reason
function createGeminiResponse(finishReason: string) {
	return {
		candidates: [{ content: { parts: [{ text: "Test" }], role: "model" }, finishReason }],
		usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
	};
}
