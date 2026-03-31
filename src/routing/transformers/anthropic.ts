import type { Env } from "../../types";
import type {
	NormalizedResponse,
	OpenAIContentPart,
	OpenAIMessage,
	OpenAIRequestBody,
	RequestTransformer,
	ResponseNormalizer,
	TransformedRequest,
} from "./types";

/**
 * Anthropic transformer — converts OpenAI format to/from Anthropic Messages API.
 *
 * Key differences:
 * - System message is a top-level field, not in messages array
 * - Messages use {role, content} where content can be text or content blocks
 * - Anthropic uses max_tokens (required), not max_tokens as optional
 * - Prompt caching via cache_control on content blocks + beta header
 */

// --- Anthropic-native types ---

interface AnthropicContentBlock {
	type: "text" | "tool_use" | "tool_result";
	text?: string;
	cache_control?: { type: "ephemeral" };
	// tool_result fields (role: "user" content block for tool results)
	tool_use_id?: string;
	content?: string;
}

interface AnthropicMessage {
	role: "user" | "assistant";
	content: string | AnthropicContentBlock[];
}

interface AnthropicRequestBody {
	model: string;
	system?: string | AnthropicContentBlock[];
	messages: AnthropicMessage[];
	max_tokens: number;
	temperature?: number;
	stream?: boolean;
	thinking?: unknown;
	output_config?: unknown;
	tools?: Array<{ name: string; description: string; input_schema: unknown }>;
	tool_choice?: { type: string; name?: string };
}

interface AnthropicResponseContentBlock {
	type: string;
	text?: string;
	thinking?: string;
	signature?: string;
	// tool_use fields
	id?: string;
	name?: string;
	input?: unknown;
}

interface AnthropicResponseBody {
	id: string;
	type: "message";
	role: "assistant";
	content: AnthropicResponseContentBlock[];
	model: string;
	stop_reason: string | null;
	usage: {
		input_tokens: number;
		output_tokens: number;
		cache_creation_input_tokens?: number;
		cache_read_input_tokens?: number;
	};
}

// --- Transformer ---

const DEFAULT_MAX_TOKENS = 16384;

/**
 * Convert OpenAI messages to Anthropic format.
 * Extracts system messages into a separate field.
 */
function convertMessages(messages: OpenAIMessage[]): {
	system: AnthropicContentBlock[] | undefined;
	messages: AnthropicMessage[];
} {
	const systemParts: string[] = [];
	const anthropicMessages: AnthropicMessage[] = [];

	for (const msg of messages) {
		if (msg.role === "system") {
			const text = extractTextContent(msg.content);
			if (text) systemParts.push(text);
			continue;
		}

		// Handle tool result messages with proper tool_result content blocks
		if (msg.role === "tool") {
			const toolCallId = msg.tool_call_id ?? "unknown";
			const resultText = extractTextContent(msg.content) ?? "";
			anthropicMessages.push({
				role: "user",
				content: [
					{ type: "tool_result", tool_use_id: toolCallId, content: resultText },
				] as unknown as AnthropicContentBlock[],
			});
			continue;
		}

		// Handle assistant messages with tool_calls → Anthropic tool_use content blocks
		if (msg.role === "assistant") {
			const oaiMsg = msg as OpenAIMessage & {
				tool_calls?: Array<{
					id: string;
					type: string;
					function: { name: string; arguments: string };
				}>;
			};
			if (oaiMsg.tool_calls && oaiMsg.tool_calls.length > 0) {
				const contentBlocks: unknown[] = [];
				const text = extractTextContent(msg.content);
				if (text) {
					contentBlocks.push({ type: "text", text });
				}
				for (const tc of oaiMsg.tool_calls) {
					let parsedInput: unknown = {};
					try {
						parsedInput = JSON.parse(tc.function.arguments);
					} catch {
						parsedInput = {};
					}
					contentBlocks.push({
						type: "tool_use",
						id: tc.id,
						name: tc.function.name,
						input: parsedInput,
					});
				}
				anthropicMessages.push({
					role: "assistant",
					content: contentBlocks as unknown as AnthropicContentBlock[],
				});
				continue;
			}
		}

		const role: "user" | "assistant" = msg.role === "assistant" ? "assistant" : "user";
		const text = extractTextContent(msg.content);
		if (text === null) continue;

		const content = text;

		// Merge consecutive same-role messages (Anthropic requires strict alternation)
		const lastMsg = anthropicMessages[anthropicMessages.length - 1];
		if (lastMsg && lastMsg.role === role) {
			const existingText = typeof lastMsg.content === "string" ? lastMsg.content : "";
			lastMsg.content = `${existingText}\n\n${content}`;
		} else {
			anthropicMessages.push({ role, content });
		}
	}

	// Apply cache_control to last system content block for prompt caching
	let system: AnthropicContentBlock[] | undefined;
	if (systemParts.length > 0) {
		const combinedSystem = systemParts.join("\n\n");
		system = [
			{
				type: "text",
				text: combinedSystem,
				cache_control: { type: "ephemeral" },
			},
		];
	}

	return { system, messages: anthropicMessages };
}

function extractTextContent(content: string | OpenAIContentPart[] | null): string | null {
	if (content === null) return null;
	if (typeof content === "string") return content;
	// Content parts array — extract text parts
	const textParts = content.filter((p) => p.type === "text" && p.text).map((p) => p.text as string);
	return textParts.length > 0 ? textParts.join("\n") : null;
}

/**
 * Map Anthropic stop_reason to OpenAI finish_reason.
 */
function mapStopReason(stopReason: string | null): string | null {
	if (stopReason === null) return null;
	switch (stopReason) {
		case "end_turn":
			return "stop";
		case "max_tokens":
			return "length";
		case "stop_sequence":
			return "stop";
		case "tool_use":
			return "tool_calls";
		default:
			return stopReason;
	}
}

export const anthropicTransformer: RequestTransformer & ResponseNormalizer = {
	needsNormalization: true,

	transformRequest(
		body: OpenAIRequestBody,
		env: Env,
		gatewayBase: string,
		_pathSuffix: string,
	): TransformedRequest {
		const { system, messages } = convertMessages(body.messages);

		const anthropicBody: AnthropicRequestBody = {
			model: body.model,
			messages,
			max_tokens: body.max_tokens ?? DEFAULT_MAX_TOKENS,
		};

		if (system) {
			anthropicBody.system = system;
		}

		if (body.temperature !== undefined) {
			anthropicBody.temperature = body.temperature;
		}

		if (body.stream !== undefined) {
			anthropicBody.stream = body.stream;
		}

		// Pass through adaptive thinking params (native Anthropic API fields)
		if (body.thinking) {
			anthropicBody.thinking = body.thinking;
		}
		if (body.output_config) {
			anthropicBody.output_config = body.output_config;
		}

		// Map OpenAI tools format to Anthropic tools format
		if (body.tools && Array.isArray(body.tools)) {
			const anthropicTools = body.tools
				.filter((t: Record<string, unknown>) => t.type === "function" && t.function)
				.map((t: Record<string, unknown>) => {
					const fn = t.function as Record<string, unknown>;
					return {
						name: fn.name as string,
						description: (fn.description as string) || "",
						input_schema: fn.parameters ?? { type: "object", properties: {} },
					};
				});
			if (anthropicTools.length > 0) {
				anthropicBody.tools = anthropicTools;
			}
		}

		// Map OpenAI tool_choice to Anthropic format
		if (body.tool_choice !== undefined) {
			if (body.tool_choice === "auto") {
				anthropicBody.tool_choice = { type: "auto" };
			} else if (body.tool_choice === "none") {
				// Omit tools entirely for "none"
				anthropicBody.tools = undefined;
			} else if (body.tool_choice === "required") {
				anthropicBody.tool_choice = { type: "any" };
			} else if (typeof body.tool_choice === "object" && body.tool_choice !== null) {
				const tc = body.tool_choice as Record<string, unknown>;
				const fn = tc.function as Record<string, unknown> | undefined;
				if (fn?.name) {
					anthropicBody.tool_choice = {
						type: "tool",
						name: fn.name as string,
					};
				}
			}
		}

		const headers: Record<string, string> = {
			"Content-Type": "application/json",
			"x-api-key": env.ANTHROPIC_API_KEY,
			"anthropic-version": "2023-06-01",
			"anthropic-beta": "prompt-caching-2024-07-31",
			"cf-aig-authorization": `Bearer ${env.CF_AIG_TOKEN}`,
		};

		return {
			// Anthropic Messages API path: /v1/messages
			url: `${gatewayBase}/anthropic/v1/messages`,
			headers,
			body: JSON.stringify(anthropicBody),
		};
	},

	normalizeResponse(responseBody: unknown): NormalizedResponse {
		const resp = responseBody as Record<string, unknown>;
		if (!resp || typeof resp !== "object" || !Array.isArray(resp.content)) {
			const respType = (resp as Record<string, unknown>)?.type ?? "unknown";
			throw new Error(
				`Unexpected Anthropic response shape: missing 'content' array (type="${respType}")`,
			);
		}
		const typedResp = responseBody as AnthropicResponseBody;

		// Extract text content — strip thinking blocks, keep text, pass through tool_use separately
		const textContent = typedResp.content
			.filter((block): block is AnthropicResponseContentBlock & { text: string } => {
				if (block.type === "thinking") return false;
				if (block.type === "text" && typeof block.text === "string") return true;
				if (block.type === "tool_use") return false; // handled below
				console.warn(
					`Anthropic response contains unexpected content block: type="${block.type}" (dropped)`,
				);
				return false;
			})
			.map((block) => block.text)
			.join("");

		// Extract tool_use blocks → OpenAI-format tool_calls
		const toolCalls = typedResp.content
			.filter(
				(
					block,
				): block is AnthropicResponseContentBlock & {
					id: string;
					name: string;
					input: unknown;
				} => block.type === "tool_use" && typeof block.id === "string",
			)
			.map((block) => ({
				id: block.id,
				type: "function" as const,
				function: {
					name: block.name,
					arguments: JSON.stringify(block.input ?? {}),
				},
			}));

		const cachedTokens =
			(typedResp.usage.cache_read_input_tokens ?? 0) +
			(typedResp.usage.cache_creation_input_tokens ?? 0);

		return {
			id: typedResp.id,
			object: "chat.completion",
			created: Math.floor(Date.now() / 1000),
			model: typedResp.model,
			choices: [
				{
					index: 0,
					message: {
						role: "assistant",
						content: textContent || null,
						...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
					},
					finish_reason: mapStopReason(typedResp.stop_reason),
				},
			],
			usage: {
				prompt_tokens: typedResp.usage.input_tokens,
				completion_tokens: typedResp.usage.output_tokens,
				total_tokens: typedResp.usage.input_tokens + typedResp.usage.output_tokens,
				prompt_tokens_details:
					cachedTokens > 0
						? {
								cached_tokens: cachedTokens,
							}
						: undefined,
			},
		};
	},
};
