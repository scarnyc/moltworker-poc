import { describe, expect, it } from "vitest";
import { openaiTransformer } from "../../src/routing/transformers/openai";
import type { OpenAIRequestBody } from "../../src/routing/transformers/types";
import type { Env } from "../../src/types";

const mockEnv = {
	OPENAI_API_KEY: "sk-test-openai-key-123456",
	CF_AIG_TOKEN: "cf-aig-test-token",
} as unknown as Env;

const gatewayBase = "https://gateway.ai.cloudflare.com/v1/acct/gw";

describe("OpenAI Transformer", () => {
	describe("transformRequest", () => {
		it("preserves the original request body fields", () => {
			const body: OpenAIRequestBody = {
				model: "gpt-5.4",
				messages: [{ role: "user", content: "Hello" }],
				temperature: 0.7,
				max_tokens: 1000,
			};

			const result = openaiTransformer.transformRequest(
				body,
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			const parsed = JSON.parse(result.body);

			expect(parsed.model).toBe("gpt-5.4");
			expect(parsed.messages).toEqual(body.messages);
			expect(parsed.temperature).toBe(0.7);
			expect(parsed.max_tokens).toBe(1000);
		});

		it("adds prompt_cache_retention: 24h to request body", () => {
			const body: OpenAIRequestBody = {
				model: "gpt-5.4",
				messages: [{ role: "user", content: "Hello" }],
			};

			const result = openaiTransformer.transformRequest(
				body,
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			const parsed = JSON.parse(result.body);

			expect(parsed.prompt_cache_retention).toBe("24h");
		});

		it("constructs correct AI Gateway URL (strips /v1 prefix)", () => {
			const body: OpenAIRequestBody = {
				model: "gpt-5.4",
				messages: [],
			};

			const result = openaiTransformer.transformRequest(
				body,
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			// AI Gateway convention: /openai/chat/completions (not /openai/v1/chat/completions)
			expect(result.url).toBe(`${gatewayBase}/openai/chat/completions`);
		});

		it("constructs correct AI Gateway URL for Responses API", () => {
			const body: OpenAIRequestBody = {
				model: "gpt-5.4",
				messages: [],
				input: "Hello",
			};

			const result = openaiTransformer.transformRequest(
				body,
				mockEnv,
				gatewayBase,
				"/v1/responses",
			);
			// AI Gateway convention: /openai/responses (not /openai/v1/responses)
			expect(result.url).toBe(`${gatewayBase}/openai/responses`);
		});

		it("includes Authorization header with OPENAI_API_KEY", () => {
			const body: OpenAIRequestBody = { model: "gpt-5.4", messages: [] };
			const result = openaiTransformer.transformRequest(
				body,
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);

			expect(result.headers.Authorization).toBe("Bearer sk-test-openai-key-123456");
		});

		it("includes cf-aig-authorization header", () => {
			const body: OpenAIRequestBody = { model: "gpt-5.4", messages: [] };
			const result = openaiTransformer.transformRequest(
				body,
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);

			expect(result.headers["cf-aig-authorization"]).toBe("Bearer cf-aig-test-token");
		});
	});

	describe("normalizeResponse", () => {
		it("passes through OpenAI response unchanged", () => {
			const response = {
				id: "chatcmpl-123",
				object: "chat.completion",
				created: 1700000000,
				model: "gpt-5.4",
				choices: [
					{ index: 0, message: { role: "assistant", content: "Hi" }, finish_reason: "stop" },
				],
				usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
			};

			const result = openaiTransformer.normalizeResponse(response);
			expect(result).toEqual(response);
		});
	});

	describe("needsNormalization", () => {
		it("is false — OpenAI responses are already in correct format", () => {
			expect(openaiTransformer.needsNormalization).toBe(false);
		});
	});
});
