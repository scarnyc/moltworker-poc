import { describe, expect, it, vi } from "vitest";
import { anthropicTransformer } from "../../src/routing/transformers/anthropic";
import type { OpenAIRequestBody } from "../../src/routing/transformers/types";
import type { Env } from "../../src/types";

const mockEnv = {
	ANTHROPIC_API_KEY: "sk-ant-test-key-123",
	CF_AIG_TOKEN: "cf-aig-test-token",
} as unknown as Env;

const gatewayBase = "https://gateway.ai.cloudflare.com/v1/acct/gw";

describe("Anthropic Transformer", () => {
	describe("transformRequest", () => {
		it("extracts system message to top-level system field", () => {
			const body: OpenAIRequestBody = {
				model: "claude-opus-4-6",
				messages: [
					{ role: "system", content: "You are a helpful assistant." },
					{ role: "user", content: "Hello" },
				],
			};

			const result = anthropicTransformer.transformRequest(
				body,
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			const parsed = JSON.parse(result.body);

			expect(parsed.system).toBeDefined();
			expect(parsed.system[0].type).toBe("text");
			expect(parsed.system[0].text).toBe("You are a helpful assistant.");
			// Messages should not contain system role
			expect(parsed.messages.every((m: { role: string }) => m.role !== "system")).toBe(true);
		});

		it("adds cache_control to system content block for prompt caching", () => {
			const body: OpenAIRequestBody = {
				model: "claude-opus-4-6",
				messages: [
					{ role: "system", content: "System prompt here" },
					{ role: "user", content: "Hello" },
				],
			};

			const result = anthropicTransformer.transformRequest(
				body,
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			const parsed = JSON.parse(result.body);

			expect(parsed.system[0].cache_control).toEqual({ type: "ephemeral" });
		});

		it("combines multiple system messages into one", () => {
			const body: OpenAIRequestBody = {
				model: "claude-opus-4-6",
				messages: [
					{ role: "system", content: "Rule 1" },
					{ role: "system", content: "Rule 2" },
					{ role: "user", content: "Hello" },
				],
			};

			const result = anthropicTransformer.transformRequest(
				body,
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			const parsed = JSON.parse(result.body);

			expect(parsed.system).toHaveLength(1);
			expect(parsed.system[0].text).toContain("Rule 1");
			expect(parsed.system[0].text).toContain("Rule 2");
		});

		it("maps tool role to user with tool_result content blocks", () => {
			const body: OpenAIRequestBody = {
				model: "claude-opus-4-6",
				messages: [
					{ role: "user", content: "Call a tool" },
					{ role: "assistant", content: "Calling tool..." },
					{ role: "tool", content: "result data", name: "brave_search", tool_call_id: "call_123" },
				],
			};

			const result = anthropicTransformer.transformRequest(
				body,
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			const parsed = JSON.parse(result.body);

			// Tool role should produce user message with tool_result content block
			const toolMsg = parsed.messages.find(
				(m: { content: unknown }) =>
					Array.isArray(m.content) &&
					m.content.some((c: { type: string }) => c.type === "tool_result"),
			);
			expect(toolMsg).toBeDefined();
			expect(toolMsg.role).toBe("user");
			expect(toolMsg.content[0].type).toBe("tool_result");
			expect(toolMsg.content[0].tool_use_id).toBe("call_123");
			expect(toolMsg.content[0].content).toBe("result data");
		});

		it("merges consecutive same-role messages for strict alternation", () => {
			const body: OpenAIRequestBody = {
				model: "claude-opus-4-6",
				messages: [
					{ role: "user", content: "First message" },
					{ role: "user", content: "Second message" },
				],
			};

			const result = anthropicTransformer.transformRequest(
				body,
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			const parsed = JSON.parse(result.body);

			// Should be merged into one user message
			expect(parsed.messages).toHaveLength(1);
			expect(parsed.messages[0].content).toContain("First message");
			expect(parsed.messages[0].content).toContain("Second message");
		});

		it("sets max_tokens from request or defaults to 16384", () => {
			const bodyWithTokens: OpenAIRequestBody = {
				model: "claude-opus-4-6",
				messages: [{ role: "user", content: "Hi" }],
				max_tokens: 2000,
			};

			const result1 = anthropicTransformer.transformRequest(
				bodyWithTokens,
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			expect(JSON.parse(result1.body).max_tokens).toBe(2000);

			const bodyNoTokens: OpenAIRequestBody = {
				model: "claude-opus-4-6",
				messages: [{ role: "user", content: "Hi" }],
			};

			const result2 = anthropicTransformer.transformRequest(
				bodyNoTokens,
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			expect(JSON.parse(result2.body).max_tokens).toBe(16384);
		});

		it("constructs correct Anthropic Messages API URL", () => {
			const body: OpenAIRequestBody = {
				model: "claude-opus-4-6",
				messages: [{ role: "user", content: "Hi" }],
			};

			const result = anthropicTransformer.transformRequest(
				body,
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			expect(result.url).toBe(`${gatewayBase}/anthropic/v1/messages`);
		});

		it("includes x-api-key header with ANTHROPIC_API_KEY", () => {
			const body: OpenAIRequestBody = {
				model: "claude-opus-4-6",
				messages: [{ role: "user", content: "Hi" }],
			};

			const result = anthropicTransformer.transformRequest(
				body,
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			expect(result.headers["x-api-key"]).toBe("sk-ant-test-key-123");
		});

		it("includes anthropic-version header", () => {
			const body: OpenAIRequestBody = {
				model: "claude-opus-4-6",
				messages: [{ role: "user", content: "Hi" }],
			};

			const result = anthropicTransformer.transformRequest(
				body,
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			expect(result.headers["anthropic-version"]).toBe("2023-06-01");
		});

		it("includes anthropic-beta prompt caching header", () => {
			const body: OpenAIRequestBody = {
				model: "claude-opus-4-6",
				messages: [{ role: "user", content: "Hi" }],
			};

			const result = anthropicTransformer.transformRequest(
				body,
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			expect(result.headers["anthropic-beta"]).toBe("prompt-caching-2024-07-31");
		});

		it("includes cf-aig-authorization header", () => {
			const body: OpenAIRequestBody = {
				model: "claude-opus-4-6",
				messages: [{ role: "user", content: "Hi" }],
			};

			const result = anthropicTransformer.transformRequest(
				body,
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			expect(result.headers["cf-aig-authorization"]).toBe("Bearer cf-aig-test-token");
		});

		describe("subscription auth (ANTHROPIC_AUTH_TOKEN)", () => {
			const subscriptionEnv = {
				ANTHROPIC_API_KEY: "sk-ant-test-key-123",
				ANTHROPIC_AUTH_TOKEN: "test-subscription-token-abc",
				CF_AIG_TOKEN: "cf-aig-test-token",
			} as unknown as Env;

			it("uses Authorization Bearer when ANTHROPIC_AUTH_TOKEN is set", () => {
				const body: OpenAIRequestBody = {
					model: "claude-opus-4-6",
					messages: [{ role: "user", content: "Hi" }],
				};

				const result = anthropicTransformer.transformRequest(
					body,
					subscriptionEnv,
					gatewayBase,
					"/v1/chat/completions",
				);
				expect(result.headers.Authorization).toBe("Bearer test-subscription-token-abc");
				expect(result.headers["x-api-key"]).toBeUndefined();
			});

			it("calls api.anthropic.com directly with subscription auth", () => {
				const body: OpenAIRequestBody = {
					model: "claude-opus-4-6",
					messages: [{ role: "user", content: "Hi" }],
				};

				const result = anthropicTransformer.transformRequest(
					body,
					subscriptionEnv,
					gatewayBase,
					"/v1/chat/completions",
				);
				expect(result.url).toBe("https://api.anthropic.com/v1/messages");
			});

			it("omits cf-aig-authorization with subscription auth", () => {
				const body: OpenAIRequestBody = {
					model: "claude-opus-4-6",
					messages: [{ role: "user", content: "Hi" }],
				};

				const result = anthropicTransformer.transformRequest(
					body,
					subscriptionEnv,
					gatewayBase,
					"/v1/chat/completions",
				);
				expect(result.headers["cf-aig-authorization"]).toBeUndefined();
			});

			it("still includes anthropic-version and anthropic-beta headers", () => {
				const body: OpenAIRequestBody = {
					model: "claude-opus-4-6",
					messages: [{ role: "user", content: "Hi" }],
				};

				const result = anthropicTransformer.transformRequest(
					body,
					subscriptionEnv,
					gatewayBase,
					"/v1/chat/completions",
				);
				expect(result.headers["anthropic-version"]).toBe("2023-06-01");
				expect(result.headers["anthropic-beta"]).toBe("prompt-caching-2024-07-31");
			});

			it("falls back to x-api-key when ANTHROPIC_AUTH_TOKEN is undefined", () => {
				const body: OpenAIRequestBody = {
					model: "claude-opus-4-6",
					messages: [{ role: "user", content: "Hi" }],
				};

				const result = anthropicTransformer.transformRequest(
					body,
					mockEnv,
					gatewayBase,
					"/v1/chat/completions",
				);
				expect(result.headers["x-api-key"]).toBe("sk-ant-test-key-123");
				expect(result.headers.Authorization).toBeUndefined();
				expect(result.url).toBe(`${gatewayBase}/anthropic/v1/messages`);
			});

			it("falls back to x-api-key when ANTHROPIC_AUTH_TOKEN is empty string", () => {
				const emptyTokenEnv = {
					...subscriptionEnv,
					ANTHROPIC_AUTH_TOKEN: "",
				} as unknown as Env;

				const body: OpenAIRequestBody = {
					model: "claude-opus-4-6",
					messages: [{ role: "user", content: "Hi" }],
				};

				const result = anthropicTransformer.transformRequest(
					body,
					emptyTokenEnv,
					gatewayBase,
					"/v1/chat/completions",
				);
				expect(result.headers["x-api-key"]).toBe("sk-ant-test-key-123");
				expect(result.headers.Authorization).toBeUndefined();
				expect(result.url).toBe(`${gatewayBase}/anthropic/v1/messages`);
			});
		});

		it("preserves temperature when set", () => {
			const body: OpenAIRequestBody = {
				model: "claude-opus-4-6",
				messages: [{ role: "user", content: "Hi" }],
				temperature: 0.5,
			};

			const result = anthropicTransformer.transformRequest(
				body,
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			expect(JSON.parse(result.body).temperature).toBe(0.5);
		});

		it("preserves stream flag when set", () => {
			const body: OpenAIRequestBody = {
				model: "claude-opus-4-6",
				messages: [{ role: "user", content: "Hi" }],
				stream: true,
			};

			const result = anthropicTransformer.transformRequest(
				body,
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			expect(JSON.parse(result.body).stream).toBe(true);
		});

		it("handles content parts array in messages", () => {
			const body: OpenAIRequestBody = {
				model: "claude-opus-4-6",
				messages: [
					{
						role: "user",
						content: [
							{ type: "text", text: "Part 1" },
							{ type: "text", text: "Part 2" },
						],
					},
				],
			};

			const result = anthropicTransformer.transformRequest(
				body,
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			const parsed = JSON.parse(result.body);
			expect(parsed.messages[0].content).toContain("Part 1");
			expect(parsed.messages[0].content).toContain("Part 2");
		});

		it("handles null content gracefully", () => {
			const body: OpenAIRequestBody = {
				model: "claude-opus-4-6",
				messages: [
					{ role: "user", content: "Hello" },
					{ role: "assistant", content: null },
					{ role: "user", content: "Continue" },
				],
			};

			const result = anthropicTransformer.transformRequest(
				body,
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			const parsed = JSON.parse(result.body);
			// Should skip null content messages
			expect(parsed.messages.length).toBeGreaterThan(0);
		});

		it("omits system field when no system messages present", () => {
			const body: OpenAIRequestBody = {
				model: "claude-opus-4-6",
				messages: [{ role: "user", content: "Hello" }],
			};

			const result = anthropicTransformer.transformRequest(
				body,
				mockEnv,
				gatewayBase,
				"/v1/chat/completions",
			);
			const parsed = JSON.parse(result.body);
			expect(parsed.system).toBeUndefined();
		});
	});

	describe("normalizeResponse", () => {
		it("converts Anthropic response to OpenAI format", () => {
			const anthropicResponse = {
				id: "msg_123",
				type: "message",
				role: "assistant",
				content: [{ type: "text", text: "Hello from Claude!" }],
				model: "claude-opus-4-6",
				stop_reason: "end_turn",
				usage: { input_tokens: 10, output_tokens: 5 },
			};

			const result = anthropicTransformer.normalizeResponse(anthropicResponse);

			expect(result.id).toBe("msg_123");
			expect(result.object).toBe("chat.completion");
			expect(result.model).toBe("claude-opus-4-6");
			expect(result.choices[0].message.role).toBe("assistant");
			expect(result.choices[0].message.content).toBe("Hello from Claude!");
			expect(result.choices[0].finish_reason).toBe("stop");
		});

		it("maps end_turn to stop finish_reason", () => {
			const resp = {
				id: "msg_1",
				type: "message",
				role: "assistant",
				content: [{ type: "text", text: "Done" }],
				model: "claude-opus-4-6",
				stop_reason: "end_turn",
				usage: { input_tokens: 1, output_tokens: 1 },
			};

			expect(anthropicTransformer.normalizeResponse(resp).choices[0].finish_reason).toBe("stop");
		});

		it("maps max_tokens to length finish_reason", () => {
			const resp = {
				id: "msg_1",
				type: "message",
				role: "assistant",
				content: [{ type: "text", text: "Truncated" }],
				model: "claude-opus-4-6",
				stop_reason: "max_tokens",
				usage: { input_tokens: 1, output_tokens: 1 },
			};

			expect(anthropicTransformer.normalizeResponse(resp).choices[0].finish_reason).toBe("length");
		});

		it("maps stop_sequence to stop finish_reason", () => {
			const resp = {
				id: "msg_1",
				type: "message",
				role: "assistant",
				content: [{ type: "text", text: "Stopped" }],
				model: "claude-opus-4-6",
				stop_reason: "stop_sequence",
				usage: { input_tokens: 1, output_tokens: 1 },
			};

			expect(anthropicTransformer.normalizeResponse(resp).choices[0].finish_reason).toBe("stop");
		});

		it("maps tool_use to tool_calls finish_reason", () => {
			const resp = {
				id: "msg_1",
				type: "message",
				role: "assistant",
				content: [{ type: "text", text: "" }],
				model: "claude-opus-4-6",
				stop_reason: "tool_use",
				usage: { input_tokens: 1, output_tokens: 1 },
			};

			expect(anthropicTransformer.normalizeResponse(resp).choices[0].finish_reason).toBe(
				"tool_calls",
			);
		});

		it("correctly maps usage tokens", () => {
			const resp = {
				id: "msg_1",
				type: "message",
				role: "assistant",
				content: [{ type: "text", text: "Hi" }],
				model: "claude-opus-4-6",
				stop_reason: "end_turn",
				usage: { input_tokens: 100, output_tokens: 50 },
			};

			const result = anthropicTransformer.normalizeResponse(resp);
			expect(result.usage?.prompt_tokens).toBe(100);
			expect(result.usage?.completion_tokens).toBe(50);
			expect(result.usage?.total_tokens).toBe(150);
		});

		it("includes cache token details when cache tokens are present", () => {
			const resp = {
				id: "msg_1",
				type: "message",
				role: "assistant",
				content: [{ type: "text", text: "Hi" }],
				model: "claude-opus-4-6",
				stop_reason: "end_turn",
				usage: {
					input_tokens: 100,
					output_tokens: 50,
					cache_read_input_tokens: 80,
					cache_creation_input_tokens: 20,
				},
			};

			const result = anthropicTransformer.normalizeResponse(resp);
			expect(result.usage?.prompt_tokens_details?.cached_tokens).toBe(100);
		});

		it("omits cache details when no cache tokens", () => {
			const resp = {
				id: "msg_1",
				type: "message",
				role: "assistant",
				content: [{ type: "text", text: "Hi" }],
				model: "claude-opus-4-6",
				stop_reason: "end_turn",
				usage: { input_tokens: 100, output_tokens: 50 },
			};

			const result = anthropicTransformer.normalizeResponse(resp);
			expect(result.usage?.prompt_tokens_details).toBeUndefined();
		});

		it("handles multiple text content blocks", () => {
			const resp = {
				id: "msg_1",
				type: "message",
				role: "assistant",
				content: [
					{ type: "text", text: "First part. " },
					{ type: "text", text: "Second part." },
				],
				model: "claude-opus-4-6",
				stop_reason: "end_turn",
				usage: { input_tokens: 1, output_tokens: 1 },
			};

			const result = anthropicTransformer.normalizeResponse(resp);
			expect(result.choices[0].message.content).toBe("First part. Second part.");
		});

		it("returns null content when no text blocks", () => {
			const resp = {
				id: "msg_1",
				type: "message",
				role: "assistant",
				content: [],
				model: "claude-opus-4-6",
				stop_reason: "end_turn",
				usage: { input_tokens: 1, output_tokens: 1 },
			};

			const result = anthropicTransformer.normalizeResponse(resp);
			expect(result.choices[0].message.content).toBeNull();
		});

		it("silently strips thinking blocks without logging", () => {
			const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
			const resp = {
				id: "msg_1",
				type: "message",
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "Let me think..." },
					{ type: "text", text: "Answer" },
				],
				model: "claude-opus-4-6",
				stop_reason: "end_turn",
				usage: { input_tokens: 10, output_tokens: 5 },
			};

			const result = anthropicTransformer.normalizeResponse(resp);
			expect(result.choices[0].message.content).toBe("Answer");
			expect(warnSpy).not.toHaveBeenCalled();
			warnSpy.mockRestore();
		});

		it("handles tool_use blocks alongside text content", () => {
			const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
			const resp = {
				id: "msg_1",
				type: "message",
				role: "assistant",
				content: [
					{ type: "tool_use", id: "tu_1", name: "search", input: { query: "test" } },
					{ type: "text", text: "Result" },
				],
				model: "claude-opus-4-6",
				stop_reason: "end_turn",
				usage: { input_tokens: 10, output_tokens: 5 },
			};

			const result = anthropicTransformer.normalizeResponse(resp);
			expect(result.choices[0].message.content).toBe("Result");
			// tool_use blocks are now handled, not warned about
			expect(result.choices[0].message.tool_calls).toHaveLength(1);
			const toolCall = result.choices[0].message.tool_calls?.[0];
			expect(toolCall?.id).toBe("tu_1");
			expect(toolCall?.function.name).toBe("search");
			expect(warnSpy).not.toHaveBeenCalled();
			warnSpy.mockRestore();
		});

		it("handles null stop_reason", () => {
			const resp = {
				id: "msg_1",
				type: "message",
				role: "assistant",
				content: [{ type: "text", text: "..." }],
				model: "claude-opus-4-6",
				stop_reason: null,
				usage: { input_tokens: 1, output_tokens: 1 },
			};

			const result = anthropicTransformer.normalizeResponse(resp);
			expect(result.choices[0].finish_reason).toBeNull();
		});
	});

	describe("needsNormalization", () => {
		it("is true — Anthropic responses need conversion to OpenAI format", () => {
			expect(anthropicTransformer.needsNormalization).toBe(true);
		});
	});
});
