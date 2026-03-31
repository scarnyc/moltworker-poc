import { describe, expect, it, vi } from "vitest";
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

describe("Anthropic transformer — tool calling edge cases", () => {
	const mockEnv = {
		ANTHROPIC_API_KEY: "test-key",
		CF_AIG_TOKEN: "test-token",
	} as unknown as Env;
	const gatewayBase = "https://gateway.ai.cloudflare.com/v1/acct/gw";
	const pathSuffix = "/v1/chat/completions";

	const sampleTools = [
		{
			type: "function",
			function: {
				name: "get_weather",
				description: "Get weather",
				parameters: { type: "object", properties: { location: { type: "string" } } },
			},
		},
	];

	describe("transformRequest — tool_choice branches", () => {
		it("maps tool_choice 'auto' to Anthropic { type: 'auto' }", () => {
			const body: OpenAIRequestBody = {
				model: "claude-opus-4-6",
				messages: [{ role: "user", content: "hello" }],
				tools: sampleTools,
				tool_choice: "auto",
			};

			const result = anthropicTransformer.transformRequest(body, mockEnv, gatewayBase, pathSuffix);
			const parsed = JSON.parse(result.body);

			expect(parsed.tool_choice).toEqual({ type: "auto" });
		});

		it("tool_choice 'none' removes tools and tool_choice from body", () => {
			const body: OpenAIRequestBody = {
				model: "claude-opus-4-6",
				messages: [{ role: "user", content: "hello" }],
				tools: sampleTools,
				tool_choice: "none",
			};

			const result = anthropicTransformer.transformRequest(body, mockEnv, gatewayBase, pathSuffix);
			const parsed = JSON.parse(result.body);

			expect(parsed.tools).toBeUndefined();
			expect(parsed.tool_choice).toBeUndefined();
		});

		it("maps specific function tool_choice to Anthropic { type: 'tool', name }", () => {
			const body: OpenAIRequestBody = {
				model: "claude-opus-4-6",
				messages: [{ role: "user", content: "hello" }],
				tools: sampleTools,
				tool_choice: { type: "function", function: { name: "get_weather" } },
			};

			const result = anthropicTransformer.transformRequest(body, mockEnv, gatewayBase, pathSuffix);
			const parsed = JSON.parse(result.body);

			expect(parsed.tool_choice).toEqual({ type: "tool", name: "get_weather" });
		});
	});

	describe("transformRequest — assistant tool_calls replay", () => {
		it("converts assistant tool_calls to Anthropic tool_use content blocks", () => {
			const body: OpenAIRequestBody = {
				model: "claude-opus-4-6",
				messages: [
					{ role: "user", content: "search for test" },
					{
						role: "assistant",
						content: "Let me search.",
						tool_calls: [
							{
								id: "tc_1",
								type: "function",
								function: { name: "search", arguments: '{"q":"test"}' },
							},
						],
					},
					{ role: "tool", tool_call_id: "tc_1", name: "search", content: "found 3 results" },
				],
			};

			const result = anthropicTransformer.transformRequest(body, mockEnv, gatewayBase, pathSuffix);
			const parsed = JSON.parse(result.body);

			// Find the assistant message with tool_use blocks
			const assistantMsg = parsed.messages.find(
				(m: Record<string, unknown>) =>
					m.role === "assistant" &&
					Array.isArray(m.content) &&
					(m.content as Array<Record<string, unknown>>).some((c) => c.type === "tool_use"),
			);
			expect(assistantMsg).toBeDefined();
			const toolUseBlock = (assistantMsg.content as Array<Record<string, unknown>>).find(
				(c) => c.type === "tool_use",
			);
			expect(toolUseBlock).toEqual({
				type: "tool_use",
				id: "tc_1",
				name: "search",
				input: { q: "test" },
			});
		});

		it("handles malformed arguments JSON in tool_calls with warning", () => {
			const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

			const body: OpenAIRequestBody = {
				model: "claude-opus-4-6",
				messages: [
					{ role: "user", content: "do something" },
					{
						role: "assistant",
						content: null,
						tool_calls: [
							{
								id: "tc_bad",
								type: "function",
								function: { name: "broken_tool", arguments: "not valid json{" },
							},
						],
					},
					{
						role: "tool",
						tool_call_id: "tc_bad",
						name: "broken_tool",
						content: "result",
					},
				],
			};

			const result = anthropicTransformer.transformRequest(body, mockEnv, gatewayBase, pathSuffix);
			const parsed = JSON.parse(result.body);

			// Should have warned about malformed JSON
			expect(warnSpy).toHaveBeenCalledWith(
				expect.stringContaining("Failed to parse tool_call arguments"),
			);

			// Find assistant message with tool_use content
			const assistantMsg = parsed.messages.find(
				(m: Record<string, unknown>) =>
					m.role === "assistant" &&
					Array.isArray(m.content) &&
					(m.content as Array<Record<string, unknown>>).some((c) => c.type === "tool_use"),
			);
			expect(assistantMsg).toBeDefined();
			const toolUseBlock = (assistantMsg.content as Array<Record<string, unknown>>).find(
				(c) => c.type === "tool_use",
			);
			expect(toolUseBlock).toBeDefined();
			expect((toolUseBlock as Record<string, unknown>).input).toEqual({});

			warnSpy.mockRestore();
		});
	});

	describe("normalizeResponse — edge cases", () => {
		it("handles multiple tool_use blocks in response", () => {
			const anthropicResponse = {
				id: "msg_multi",
				type: "message",
				role: "assistant",
				content: [
					{ type: "tool_use", id: "t1", name: "search", input: { q: "a" } },
					{ type: "tool_use", id: "t2", name: "fetch", input: { url: "b" } },
					{ type: "text", text: "Checking..." },
				],
				model: "claude-opus-4-6",
				stop_reason: "tool_use",
				usage: { input_tokens: 100, output_tokens: 60 },
			};

			const result = anthropicTransformer.normalizeResponse(anthropicResponse);

			expect(result.choices[0].message.tool_calls).toHaveLength(2);
			expect(result.choices[0].message.tool_calls?.[0].id).toBe("t1");
			expect(result.choices[0].message.tool_calls?.[0].function.name).toBe("search");
			expect(result.choices[0].message.tool_calls?.[1].id).toBe("t2");
			expect(result.choices[0].message.tool_calls?.[1].function.name).toBe("fetch");
			expect(result.choices[0].message.content).toBe("Checking...");
			expect(result.choices[0].finish_reason).toBe("tool_calls");
		});

		it("drops tool_use blocks with missing name field", () => {
			const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

			const anthropicResponse = {
				id: "msg_no_name",
				type: "message",
				role: "assistant",
				content: [
					{ type: "tool_use", id: "t1", input: {} },
					{ type: "text", text: "ok" },
				],
				model: "claude-opus-4-6",
				stop_reason: "end_turn",
				usage: { input_tokens: 50, output_tokens: 20 },
			};

			const result = anthropicTransformer.normalizeResponse(anthropicResponse);

			// tool_use block with missing name should be filtered out by the typeof check
			const toolCalls = result.choices[0].message.tool_calls;
			expect(toolCalls).toBeUndefined();
			expect(result.choices[0].message.content).toBe("ok");

			warnSpy.mockRestore();
		});

		it("drops tool_use blocks with missing id field", () => {
			const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

			const anthropicResponse = {
				id: "msg_no_id",
				type: "message",
				role: "assistant",
				content: [
					{ type: "tool_use", name: "search", input: {} },
					{ type: "text", text: "ok" },
				],
				model: "claude-opus-4-6",
				stop_reason: "end_turn",
				usage: { input_tokens: 50, output_tokens: 20 },
			};

			const result = anthropicTransformer.normalizeResponse(anthropicResponse);

			const toolCalls = result.choices[0].message.tool_calls;
			expect(toolCalls).toBeUndefined();
			expect(result.choices[0].message.content).toBe("ok");

			warnSpy.mockRestore();
		});

		it("handles tool_use with null input", () => {
			const anthropicResponse = {
				id: "msg_null_input",
				type: "message",
				role: "assistant",
				content: [{ type: "tool_use", id: "t1", name: "search", input: null }],
				model: "claude-opus-4-6",
				stop_reason: "tool_use",
				usage: { input_tokens: 50, output_tokens: 20 },
			};

			const result = anthropicTransformer.normalizeResponse(anthropicResponse);

			expect(result.choices[0].message.tool_calls).toHaveLength(1);
			expect(result.choices[0].message.tool_calls?.[0].function.arguments).toBe("{}");
		});

		it("handles missing usage object in response", () => {
			const anthropicResponse = {
				id: "msg_no_usage",
				type: "message",
				role: "assistant",
				content: [{ type: "text", text: "hi" }],
				model: "claude-opus-4-6",
				stop_reason: "end_turn",
				usage: undefined,
			};

			expect(() => anthropicTransformer.normalizeResponse(anthropicResponse)).toThrowError(
				/missing 'usage' object/,
			);
		});
	});

	describe("transformRequest — tool definition edge cases", () => {
		it("filters out tools with missing function.name", () => {
			const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

			const body: OpenAIRequestBody = {
				model: "claude-opus-4-6",
				messages: [{ role: "user", content: "hello" }],
				tools: [
					{
						type: "function",
						function: {
							name: "valid_tool",
							description: "A valid tool",
							parameters: { type: "object", properties: {} },
						},
					},
					{
						type: "function",
						function: { description: "no name" },
					},
				],
			};

			const result = anthropicTransformer.transformRequest(body, mockEnv, gatewayBase, pathSuffix);
			const parsed = JSON.parse(result.body);

			expect(warnSpy).toHaveBeenCalledWith(
				expect.stringContaining("Tool definition missing function.name"),
			);
			expect(parsed.tools).toHaveLength(1);
			expect(parsed.tools[0].name).toBe("valid_tool");

			warnSpy.mockRestore();
		});

		it("handles empty tools array — no tools field in output", () => {
			const body: OpenAIRequestBody = {
				model: "claude-opus-4-6",
				messages: [{ role: "user", content: "hello" }],
				tools: [],
			};

			const result = anthropicTransformer.transformRequest(body, mockEnv, gatewayBase, pathSuffix);
			const parsed = JSON.parse(result.body);

			expect(parsed.tools).toBeUndefined();
		});
	});

	describe("convertMessages — tool result edge cases", () => {
		it("warns when tool result message has no tool_call_id", () => {
			const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

			const body: OpenAIRequestBody = {
				model: "claude-opus-4-6",
				messages: [
					{ role: "user", content: "do something" },
					{ role: "assistant", content: "calling tool" },
					{ role: "tool", content: "result", name: "test" },
				],
			};

			const result = anthropicTransformer.transformRequest(body, mockEnv, gatewayBase, pathSuffix);
			const parsed = JSON.parse(result.body);

			expect(warnSpy).toHaveBeenCalledWith(
				expect.stringContaining("Tool result message missing tool_call_id"),
			);

			// Should use "unknown" fallback for tool_use_id
			const toolResultMsg = parsed.messages.find(
				(m: Record<string, unknown>) =>
					Array.isArray(m.content) &&
					(m.content as Array<Record<string, unknown>>).some((c) => c.type === "tool_result"),
			);
			expect(toolResultMsg).toBeDefined();
			expect(toolResultMsg.content[0].tool_use_id).toBe("unknown");

			warnSpy.mockRestore();
		});

		it("tool result followed by user message — no content corruption", () => {
			const body: OpenAIRequestBody = {
				model: "claude-opus-4-6",
				messages: [
					{ role: "user", content: "search for something" },
					{ role: "assistant", content: "Searching now." },
					{
						role: "tool",
						tool_call_id: "tc_99",
						name: "search",
						content: "found 5 results",
					},
					{ role: "user", content: "show me the first one" },
				],
			};

			const result = anthropicTransformer.transformRequest(body, mockEnv, gatewayBase, pathSuffix);
			const parsed = JSON.parse(result.body);

			// Find the tool_result message
			const toolResultMsg = parsed.messages.find(
				(m: Record<string, unknown>) =>
					Array.isArray(m.content) &&
					(m.content as Array<Record<string, unknown>>).some((c) => c.type === "tool_result"),
			);
			expect(toolResultMsg).toBeDefined();
			expect(toolResultMsg.role).toBe("user");
			expect(toolResultMsg.content).toHaveLength(1);
			expect(toolResultMsg.content[0].type).toBe("tool_result");
			expect(toolResultMsg.content[0].content).toBe("found 5 results");

			// Find the subsequent user message — should be separate and not merged
			const userMessages = parsed.messages.filter(
				(m: Record<string, unknown>) => m.role === "user" && typeof m.content === "string",
			);
			const lastUserMsg = userMessages[userMessages.length - 1];
			expect(lastUserMsg).toBeDefined();
			expect(lastUserMsg.content).toBe("show me the first one");
			// Verify content is NOT contaminated with the tool result
			expect(lastUserMsg.content).not.toContain("found 5 results");
		});
	});
});
