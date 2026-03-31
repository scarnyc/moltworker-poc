import { describe, expect, it } from "vitest";
import { anthropicTransformer } from "../../src/routing/transformers/anthropic";
import type { OpenAIRequestBody } from "../../src/routing/transformers/types";
import type { Env } from "../../src/types";

describe("Anthropic transformer — tool calling", () => {
	const mockEnv = {
		ANTHROPIC_API_KEY: "test-key",
		CF_AIG_TOKEN: "test-token",
	} as unknown as Env;
	const gatewayBase = "https://gateway.ai.cloudflare.com/v1/acct/gw";
	const pathSuffix = "/v1/chat/completions";

	describe("transformRequest — tools", () => {
		it("maps OpenAI tools to Anthropic tools format", () => {
			const body: OpenAIRequestBody = {
				model: "claude-opus-4-6",
				messages: [{ role: "user", content: "hello" }],
				tools: [
					{
						type: "function",
						function: {
							name: "get_weather",
							description: "Get weather for a location",
							parameters: {
								type: "object",
								properties: { location: { type: "string" } },
								required: ["location"],
							},
						},
					},
				],
			};

			const result = anthropicTransformer.transformRequest(body, mockEnv, gatewayBase, pathSuffix);
			const parsed = JSON.parse(result.body);

			expect(parsed.tools).toBeDefined();
			expect(parsed.tools).toHaveLength(1);
			expect(parsed.tools[0].name).toBe("get_weather");
			expect(parsed.tools[0].input_schema).toEqual({
				type: "object",
				properties: { location: { type: "string" } },
				required: ["location"],
			});
		});

		it("maps tool_choice 'required' to Anthropic 'any'", () => {
			const body: OpenAIRequestBody = {
				model: "claude-opus-4-6",
				messages: [{ role: "user", content: "hello" }],
				tools: [
					{
						type: "function",
						function: { name: "test", description: "test", parameters: {} },
					},
				],
				tool_choice: "required",
			};

			const result = anthropicTransformer.transformRequest(body, mockEnv, gatewayBase, pathSuffix);
			const parsed = JSON.parse(result.body);

			expect(parsed.tool_choice).toEqual({ type: "any" });
		});

		it("converts tool result messages to Anthropic tool_result blocks", () => {
			const body: OpenAIRequestBody = {
				model: "claude-opus-4-6",
				messages: [
					{ role: "user", content: "What's the weather?" },
					{ role: "assistant", content: "Let me check." },
					{ role: "tool", tool_call_id: "toolu_abc", name: "get_weather", content: "72°F sunny" },
				],
			};

			const result = anthropicTransformer.transformRequest(body, mockEnv, gatewayBase, pathSuffix);
			const parsed = JSON.parse(result.body);

			// Tool result should be a user message with tool_result content block
			const toolResultMsg = parsed.messages.find(
				(m: Record<string, unknown>) =>
					Array.isArray(m.content) &&
					(m.content as Array<Record<string, unknown>>).some((c) => c.type === "tool_result"),
			);
			expect(toolResultMsg).toBeDefined();
			expect(toolResultMsg.role).toBe("user");
			expect(toolResultMsg.content[0].type).toBe("tool_result");
			expect(toolResultMsg.content[0].tool_use_id).toBe("toolu_abc");
			expect(toolResultMsg.content[0].content).toBe("72°F sunny");
		});

		it("does not add tools to Anthropic body when none provided", () => {
			const body: OpenAIRequestBody = {
				model: "claude-opus-4-6",
				messages: [{ role: "user", content: "hello" }],
			};

			const result = anthropicTransformer.transformRequest(body, mockEnv, gatewayBase, pathSuffix);
			const parsed = JSON.parse(result.body);

			expect(parsed.tools).toBeUndefined();
			expect(parsed.tool_choice).toBeUndefined();
		});
	});

	describe("normalizeResponse — tool_use blocks", () => {
		it("normalizes tool_use response blocks to OpenAI tool_calls", () => {
			const anthropicResponse = {
				id: "msg_123",
				type: "message",
				role: "assistant",
				content: [
					{ type: "text", text: "Let me check that." },
					{ type: "tool_use", id: "toolu_abc", name: "get_weather", input: { location: "NYC" } },
				],
				model: "claude-opus-4-6",
				stop_reason: "tool_use",
				usage: { input_tokens: 100, output_tokens: 50 },
			};

			const result = anthropicTransformer.normalizeResponse(anthropicResponse);

			expect(result.choices[0].message.content).toBe("Let me check that.");
			expect(result.choices[0].message.tool_calls).toBeDefined();
			expect(result.choices[0].message.tool_calls).toHaveLength(1);

			const toolCall = result.choices[0].message.tool_calls?.[0];
			expect(toolCall).toEqual({
				id: "toolu_abc",
				type: "function",
				function: { name: "get_weather", arguments: '{"location":"NYC"}' },
			});
			expect(result.choices[0].finish_reason).toBe("tool_calls");
		});

		it("normalizes text-only response without tool_calls", () => {
			const anthropicResponse = {
				id: "msg_456",
				type: "message",
				role: "assistant",
				content: [{ type: "text", text: "Hello there!" }],
				model: "claude-opus-4-6",
				stop_reason: "end_turn",
				usage: { input_tokens: 50, output_tokens: 20 },
			};

			const result = anthropicTransformer.normalizeResponse(anthropicResponse);

			expect(result.choices[0].message.content).toBe("Hello there!");
			expect(result.choices[0].message.tool_calls).toBeUndefined();
			expect(result.choices[0].finish_reason).toBe("stop");
		});
	});
});
