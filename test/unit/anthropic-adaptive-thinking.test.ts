import { describe, expect, it } from "vitest";
import { anthropicTransformer } from "../../src/routing/transformers/anthropic";
import type { Env } from "../../src/types";

const mockEnv = {
	ANTHROPIC_API_KEY: "sk-ant-test-key-123",
	CF_AIG_TOKEN: "cf-aig-test-token",
} as unknown as Env;

const gatewayBase = "https://gateway.ai.cloudflare.com/v1/acct/gw";

describe("Anthropic adaptive thinking", () => {
	describe("transformRequest — thinking passthrough", () => {
		it("passes thinking and output_config to Anthropic request body", () => {
			const result = anthropicTransformer.transformRequest(
				{
					model: "claude-opus-4-6",
					messages: [{ role: "user", content: "test" }],
					thinking: { type: "adaptive" },
					output_config: { effort: "medium" },
				},
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			const body = JSON.parse(result.body);
			expect(body.thinking).toEqual({ type: "adaptive" });
			expect(body.output_config).toEqual({ effort: "medium" });
		});

		it("passes thinking with high effort", () => {
			const result = anthropicTransformer.transformRequest(
				{
					model: "claude-opus-4-6",
					messages: [{ role: "user", content: "test" }],
					thinking: { type: "adaptive" },
					output_config: { effort: "high" },
				},
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			const body = JSON.parse(result.body);
			expect(body.thinking).toEqual({ type: "adaptive" });
			expect(body.output_config).toEqual({ effort: "high" });
		});

		it("passes thinking with max effort (Opus 4.6 only)", () => {
			const result = anthropicTransformer.transformRequest(
				{
					model: "claude-opus-4-6",
					messages: [{ role: "user", content: "test" }],
					thinking: { type: "adaptive" },
					output_config: { effort: "max" },
				},
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			const body = JSON.parse(result.body);
			expect(body.thinking).toEqual({ type: "adaptive" });
			expect(body.output_config).toEqual({ effort: "max" });
		});

		it("omits thinking and output_config when not present in request", () => {
			const result = anthropicTransformer.transformRequest(
				{
					model: "claude-opus-4-6",
					messages: [{ role: "user", content: "test" }],
				},
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			const body = JSON.parse(result.body);
			expect(body.thinking).toBeUndefined();
			expect(body.output_config).toBeUndefined();
		});

		it("passes thinking without output_config (uses default effort)", () => {
			const result = anthropicTransformer.transformRequest(
				{
					model: "claude-opus-4-6",
					messages: [{ role: "user", content: "test" }],
					thinking: { type: "adaptive" },
				},
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			const body = JSON.parse(result.body);
			expect(body.thinking).toEqual({ type: "adaptive" });
			expect(body.output_config).toBeUndefined();
		});

		it("does not interfere with other request fields", () => {
			const result = anthropicTransformer.transformRequest(
				{
					model: "claude-opus-4-6",
					messages: [
						{ role: "system", content: "You are helpful." },
						{ role: "user", content: "test" },
					],
					temperature: 0.5,
					max_tokens: 2000,
					thinking: { type: "adaptive" },
					output_config: { effort: "low" },
				},
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			const body = JSON.parse(result.body);
			expect(body.temperature).toBe(0.5);
			expect(body.max_tokens).toBe(2000);
			expect(body.system).toBeDefined();
			expect(body.thinking).toEqual({ type: "adaptive" });
			expect(body.output_config).toEqual({ effort: "low" });
		});
	});

	describe("normalizeResponse — thinking block stripping", () => {
		it("strips thinking blocks from response, keeps text only", () => {
			const normalized = anthropicTransformer.normalizeResponse({
				id: "msg-123",
				type: "message",
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "Let me reason about this...", signature: "abc123" },
					{ type: "text", text: "The answer is 42." },
				],
				model: "claude-opus-4-6",
				stop_reason: "end_turn",
				usage: { input_tokens: 100, output_tokens: 50 },
			});
			expect(normalized.choices[0].message.content).toBe("The answer is 42.");
		});

		it("handles multiple thinking blocks interleaved with text", () => {
			const normalized = anthropicTransformer.normalizeResponse({
				id: "msg-456",
				type: "message",
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "First thought...", signature: "sig1" },
					{ type: "text", text: "Part one. " },
					{ type: "thinking", thinking: "Second thought...", signature: "sig2" },
					{ type: "text", text: "Part two." },
				],
				model: "claude-opus-4-6",
				stop_reason: "end_turn",
				usage: { input_tokens: 100, output_tokens: 80 },
			});
			expect(normalized.choices[0].message.content).toBe("Part one. Part two.");
		});

		it("returns null content when response has only thinking blocks", () => {
			const normalized = anthropicTransformer.normalizeResponse({
				id: "msg-789",
				type: "message",
				role: "assistant",
				content: [{ type: "thinking", thinking: "Just reasoning...", signature: "sig3" }],
				model: "claude-opus-4-6",
				stop_reason: "end_turn",
				usage: { input_tokens: 50, output_tokens: 30 },
			});
			expect(normalized.choices[0].message.content).toBeNull();
		});

		it("handles standard response without thinking blocks unchanged", () => {
			const normalized = anthropicTransformer.normalizeResponse({
				id: "msg-std",
				type: "message",
				role: "assistant",
				content: [{ type: "text", text: "Simple response." }],
				model: "claude-opus-4-6",
				stop_reason: "end_turn",
				usage: { input_tokens: 10, output_tokens: 5 },
			});
			expect(normalized.choices[0].message.content).toBe("Simple response.");
		});
	});
});
