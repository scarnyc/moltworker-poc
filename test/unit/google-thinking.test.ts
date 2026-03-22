import { describe, expect, it } from "vitest";
import { googleTransformer } from "../../src/routing/transformers/google";
import type { Env } from "../../src/types";

const mockEnv = {
	GOOGLE_AI_KEY: "test-google-ai-key",
	CF_AIG_TOKEN: "cf-aig-test-token",
} as unknown as Env;

const gatewayBase = "https://gateway.ai.cloudflare.com/v1/acct/gw";

describe("Google Gemini thinking", () => {
	describe("reasoning.effort → thinkingConfig mapping", () => {
		it("maps medium effort to medium thinkingLevel", () => {
			const result = googleTransformer.transformRequest(
				{
					model: "gemini-3.1-flash-lite",
					messages: [{ role: "user", content: "test" }],
					reasoning: { effort: "medium" },
				},
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			const body = JSON.parse(result.body);
			expect(body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: "medium" });
		});

		it("maps high effort to high thinkingLevel", () => {
			const result = googleTransformer.transformRequest(
				{
					model: "gemini-3.1-flash-lite",
					messages: [{ role: "user", content: "test" }],
					reasoning: { effort: "high" },
				},
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			const body = JSON.parse(result.body);
			expect(body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: "high" });
		});

		it("maps xhigh effort to high thinkingLevel", () => {
			const result = googleTransformer.transformRequest(
				{
					model: "gemini-3.1-flash-lite",
					messages: [{ role: "user", content: "test" }],
					reasoning: { effort: "xhigh" },
				},
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			const body = JSON.parse(result.body);
			expect(body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: "high" });
		});

		it("maps max effort to high thinkingLevel", () => {
			const result = googleTransformer.transformRequest(
				{
					model: "gemini-3.1-flash-lite",
					messages: [{ role: "user", content: "test" }],
					reasoning: { effort: "max" },
				},
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			const body = JSON.parse(result.body);
			expect(body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: "high" });
		});

		it("maps low effort to low thinkingLevel", () => {
			const result = googleTransformer.transformRequest(
				{
					model: "gemini-3.1-flash-lite",
					messages: [{ role: "user", content: "test" }],
					reasoning: { effort: "low" },
				},
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			const body = JSON.parse(result.body);
			expect(body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: "low" });
		});

		it("maps none effort to minimal thinkingLevel", () => {
			const result = googleTransformer.transformRequest(
				{
					model: "gemini-3.1-flash-lite",
					messages: [{ role: "user", content: "test" }],
					reasoning: { effort: "none" },
				},
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			const body = JSON.parse(result.body);
			expect(body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: "minimal" });
		});

		it("maps minimal effort to minimal thinkingLevel", () => {
			const result = googleTransformer.transformRequest(
				{
					model: "gemini-3.1-flash-lite",
					messages: [{ role: "user", content: "test" }],
					reasoning: { effort: "minimal" },
				},
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			const body = JSON.parse(result.body);
			expect(body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: "minimal" });
		});

		it("defaults unknown effort to medium thinkingLevel", () => {
			const result = googleTransformer.transformRequest(
				{
					model: "gemini-3.1-flash-lite",
					messages: [{ role: "user", content: "test" }],
					reasoning: { effort: "unknown_value" },
				},
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			const body = JSON.parse(result.body);
			expect(body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: "medium" });
		});

		it("ignores reasoning when it is a string instead of an object", () => {
			const result = googleTransformer.transformRequest(
				{
					model: "gemini-3.1-flash-lite",
					messages: [{ role: "user", content: "test" }],
					reasoning: "high",
				},
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			const body = JSON.parse(result.body);
			expect(body.generationConfig?.thinkingConfig).toBeUndefined();
		});

		it("ignores reasoning when it is an array", () => {
			const result = googleTransformer.transformRequest(
				{
					model: "gemini-3.1-flash-lite",
					messages: [{ role: "user", content: "test" }],
					reasoning: ["high"],
				},
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			const body = JSON.parse(result.body);
			expect(body.generationConfig?.thinkingConfig).toBeUndefined();
		});

		it("ignores reasoning object when effort field is missing", () => {
			const result = googleTransformer.transformRequest(
				{
					model: "gemini-3.1-flash-lite",
					messages: [{ role: "user", content: "test" }],
					reasoning: { something_else: true },
				},
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			const body = JSON.parse(result.body);
			expect(body.generationConfig?.thinkingConfig).toBeUndefined();
		});

		it("ignores reasoning object when effort is a number", () => {
			const result = googleTransformer.transformRequest(
				{
					model: "gemini-3.1-flash-lite",
					messages: [{ role: "user", content: "test" }],
					reasoning: { effort: 42 },
				},
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			const body = JSON.parse(result.body);
			expect(body.generationConfig?.thinkingConfig).toBeUndefined();
		});

		it("omits thinkingConfig when no reasoning in request", () => {
			const result = googleTransformer.transformRequest(
				{
					model: "gemini-3.1-flash-lite",
					messages: [{ role: "user", content: "test" }],
				},
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			const body = JSON.parse(result.body);
			expect(body.generationConfig?.thinkingConfig).toBeUndefined();
		});

		it("preserves other generationConfig fields alongside thinkingConfig", () => {
			const result = googleTransformer.transformRequest(
				{
					model: "gemini-3.1-flash-lite",
					messages: [{ role: "user", content: "test" }],
					temperature: 0.7,
					max_tokens: 2000,
					reasoning: { effort: "high" },
				},
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			const body = JSON.parse(result.body);
			expect(body.generationConfig.temperature).toBe(0.7);
			expect(body.generationConfig.maxOutputTokens).toBe(2000);
			expect(body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: "high" });
		});
	});
});
