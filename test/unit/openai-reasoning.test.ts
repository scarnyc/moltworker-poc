import { describe, expect, it } from "vitest";
import { openaiTransformer } from "../../src/routing/transformers/openai";
import type { Env } from "../../src/types";

const mockEnv = {
	OPENAI_API_KEY: "sk-test-openai-key-123456",
	CF_AIG_TOKEN: "cf-aig-test-token",
} as unknown as Env;

const gatewayBase = "https://gateway.ai.cloudflare.com/v1/acct/gw";

describe("OpenAI reasoning passthrough", () => {
	it("passes reasoning.effort through to OpenAI request body", () => {
		const result = openaiTransformer.transformRequest(
			{
				model: "gpt-5.4",
				messages: [{ role: "user", content: "test" }],
				reasoning: { effort: "high" },
			},
			mockEnv,
			gatewayBase,
			"/v1/chat/completions",
		);
		const body = JSON.parse(result.body);
		expect(body.reasoning).toEqual({ effort: "high" });
	});

	it("passes reasoning with different effort levels", () => {
		for (const effort of ["none", "minimal", "low", "medium", "high", "xhigh"]) {
			const result = openaiTransformer.transformRequest(
				{
					model: "gpt-5.4",
					messages: [{ role: "user", content: "test" }],
					reasoning: { effort },
				},
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			const body = JSON.parse(result.body);
			expect(body.reasoning).toEqual({ effort });
		}
	});

	it("omits reasoning when not present in request", () => {
		const result = openaiTransformer.transformRequest(
			{
				model: "gpt-5.4",
				messages: [{ role: "user", content: "test" }],
			},
			mockEnv,
			gatewayBase,
			"/v1/chat/completions",
		);
		const body = JSON.parse(result.body);
		expect(body.reasoning).toBeUndefined();
	});

	it("preserves reasoning alongside other request fields", () => {
		const result = openaiTransformer.transformRequest(
			{
				model: "gpt-5.4",
				messages: [{ role: "user", content: "test" }],
				temperature: 0.5,
				max_tokens: 2000,
				reasoning: { effort: "medium" },
			},
			mockEnv,
			gatewayBase,
			"/v1/chat/completions",
		);
		const body = JSON.parse(result.body);
		expect(body.reasoning).toEqual({ effort: "medium" });
		expect(body.temperature).toBe(0.5);
		expect(body.max_tokens).toBe(2000);
		expect(body.prompt_cache_retention).toBe("24h");
	});
});
