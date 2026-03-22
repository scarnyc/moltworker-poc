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
	type: "text";
	text: string;
	cache_control?: { type: "ephemeral" };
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
}

interface AnthropicResponseContentBlock {
	type: string;
	text?: string;
	thinking?: string;
	signature?: string;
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

const DEFAULT_MAX_TOKENS = 4096;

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

		// Map "tool" role to "user" with tool result prefix (Anthropic expects user/assistant alternation)
		const role: "user" | "assistant" = msg.role === "assistant" ? "assistant" : "user";
		const text = extractTextContent(msg.content);
		if (text === null) continue;

		const content = msg.role === "tool" ? `[Tool result: ${msg.name ?? "unknown"}]\n${text}` : text;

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

		// Extract text content — strip thinking blocks, log unexpected types, keep only text
		const textContent = typedResp.content
			.filter(
				(block): block is AnthropicResponseContentBlock & { text: string } => {
					if (block.type === "thinking") return false;
					if (block.type === "text" && typeof block.text === "string")
						return true;
					console.warn(
						`Anthropic response contains unexpected content block: type="${block.type}" (dropped)`,
					);
					return false;
				},
			)
			.map((block) => block.text)
			.join("");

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
